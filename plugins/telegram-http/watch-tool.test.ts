import { test, expect } from 'bun:test'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChildrenReader } from './children-view.ts'
import { ObservationPut } from './onsen-observation.ts'
import { osProcStart } from './onsen-status.ts'
import { programRecord } from './screen-status.ts'
import { Watch, PeekResponder } from './watch-tool.ts'
import { startTgDaemon, until } from './test-fixtures/tg-daemon.ts'
import { startBotApiMock } from './test-fixtures/tg-bot-api-mock.ts'

const now = Date.parse('2026-12-11T08:00:00Z'), at = (s: number) => new Date(now - s * 1000).toISOString()
const child = { id: 'a7', kind: 'subagent', title: '核對佇列', parent: 'main', state: 'running', started_at: at(120), last_activity_at: at(12),
  doing: { kind: 'tool', tool: 'Read', what: 'queue.ts' } }
const members = [
  { agent: 'atlas', state: 'idle', verdict: { kind: 'walled', level: 1, since: at(600), evidence: '至 17:00' }, background: { agents: 0 }, queue: { pending: 0 } },
  { agent: 'iris', state: 'idle', since: at(240), detail: { queued_joey: 0, background: { agents: 0 } } },
  { agent: 'themis', state: 'busy', verdict: { kind: 'tool_hung', level: 2, since: at(420), evidence: 'Bash，已 7 分' },
    background: { agents: 1, agent_details: [{ state: 'running', last_activity_at: at(320) }] }, queue: { pending: 2, oldest_at: at(180) } },
]
const options = { agent: 'nestor', now: () => now, children: () => ({ children: [child], running: 1, read_at: at(0), truncated: false }) as any,
  transcript: () => null, localStatus: () => ({ state: 'idle' }) }
test('area ordered by severity and time, older member, local children, and self fallback on a denied wildcard', async () => {
  let requests: string[] = []
  const watch = new Watch({ ...options, request: async (_m, p) => { requests.push(p); return { status: 200, json: { agents: members } } } })
  const lines = (await watch.call({})).split('\n')
  expect(requests).toEqual(['/status?agent=*'])
  expect(lines[0]).toBe('🔴 themis　工具逾時　15:53 起（7 分）　Bash，已 7 分　子 agent 1 執行／1 異常　佇列 2（最早 3 分前）')
  expect(lines[1]).toContain('iris　閒置（沒有判定）')
  expect(lines[2]).toContain('ℹ atlas　額度受限')
  expect(lines[2]).not.toContain('17:00')   // the limit's end time is not shown to a reader Joey has not named (QUOTA_TEXT_AGENTS)
  expect(lines[4]).toContain('核對佇列　[a7]'); expect(lines[4]).toContain('Read queue.ts　靜默 12 秒')
  expect(lines[5]).toContain('watch(member="themis", minutes=3)')
  requests = []
  const own = new Watch({ ...options, request: async (_m, p) => {
    requests.push(p); return p.endsWith('*') ? { status: 403, json: {} } : { status: 200, json: { agents: [{ agent: 'nestor', state: 'idle' }] } }
  } })
  expect(await own.call({})).toContain('nestor　閒置')
  expect(requests).toEqual(['/status?agent=*','/status?agent=nestor'])
  expect(await new Watch(options).call({})).toContain('核對佇列')
})
test('member envelope, extended child rows, lanes, queue and 403', async () => {
  const watch = new Watch({ ...options, request: async (_m, p) => p.endsWith('/themis') ? { status: 200, json: { data: { name: 'themis', status: {
    ...members[2], background: { agents: 1, agent_details: [{ ...child, model: 'sonnet', last_tool: { name: 'Read', what: 'queue.ts' }, doing: null,
      result: '已核對', quiet_s: 185 }] }, sessions: [{ id: 'lane.1', kind: 'lane', activity: 'running' }],
    queue: { pending: 1, items: [{ kind: 'message', from: 'joey', at: at(180), preview: '核對進度' }] },
  } } } } : { status: 403, json: {} } })
  const text = await watch.call({ member: 'themis' })
  for (const v of ['工作中', '工具逾時', '上層 main', 'sonnet', '15:58 開始', 'Read queue.ts', '🟡靜默 185 秒', '結果 已核對', 'lane.1', '排隊 15:57', '核對進度']) expect(text).toContain(v)
  expect(await watch.call({ member: 'no' })).toBe('你沒有權限查看 no 的現況。')
})
test('local resolver binds main, lane and subagent to owned files, including sidechains; unknown targets stay local', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'watch-owner-'))
  const line = JSON.stringify({ type: 'assistant', timestamp: at(10), isSidechain: true, message: { content: [{ type: 'text', text: '已核對' }] } }) + '\n'
  mkdirSync(join(dir, 's', 'subagents'), { recursive: true }); mkdirSync(join(dir, 'worker', 'subagents'), { recursive: true })
  for (const f of ['s.jsonl', 'worker.jsonl','s/subagents/agent-a.jsonl','worker/subagents/agent-b.jsonl','outside.jsonl']) writeFileSync(join(dir,f), line)
  writeFileSync(join(dir, 's/subagents/agent-a.meta.json'), JSON.stringify({ toolUseId: 'toolu_dispatch' }))
  symlinkSync(join(dir, 'outside.jsonl'), join(dir, 's/subagents/agent-link.jsonl'))
  const children = new ChildrenReader({ main: () => ({ dir, session_id: 's', alive: true }), routingFile: '',
    lanes: () => [{ id: 'lane.1', kind: 'reflex', session_id: 'worker', transcript: join(dir, 'worker.jsonl'), run: { state: 'running', at: at(120) } }] })
  const watch = new Watch({ ...options, transcript: t => children.transcriptFor(t) })
  for (const target of ['main','a','b','lane.1','toolu_dispatch']) {
    const text = await watch.call({ minutes: 2, target })
    expect(text).toContain(`nestor／${target}　15:58–16:00`); expect(text).toContain('15:59　已核對')
  }
  for (const target of ['elsewhere', '../outside', 'link']) expect(watch.ownSteps(target, 2)).toBeNull()
})
test('remote minutes post and long poll; done, pending, expired, 403, rejected parameters make no request', async () => {
  const seen: any[] = []
  let state = 'done', fail = ''
  const watch = new Watch({ ...options, request: async (m, p, body, timeout) => {
    seen.push([m,p,body,timeout])
    if (m === fail) return { status: 403, json: {} }
    return m === 'POST' ? { status: 201, json: { id: 'peek-1' } } : { status: 200, json: { state, steps: {
      target: 'lane.1', from: at(120), to: at(0), steps: [{ kind: 'thinking', at: at(10) }], truncated: false } } }
  } })
  const args = { member: 'themis', minutes: 2, target: 'lane.1' }
  expect(await watch.call({ ...args, minutse: 1 })).toContain('不是參數'); expect(seen).toEqual([])
  expect(await watch.call(args)).toContain('themis／lane.1')
  expect(seen).toEqual([['POST','/v1/members/themis/peek',{ target: 'lane.1', minutes: 2 },5000],['GET','/v1/peek/peek-1?wait=25',undefined,26000]])
  state = 'expired'; expect(await watch.call(args)).toBe('themis 的常駐程式沒有回應（版本太舊或不在線）。')
  state = 'pending'; expect(await watch.call(args)).toContain('仍未回覆')
  for (fail of ['GET','POST']) expect(await watch.call(args)).toBe('你沒有權限查看 themis 的現況。')
})
test('observation response answers owned targets once, shortens one heartbeat and accepts a legacy response', async () => {
  let reports = 0, answers: any[] = []
  const steps = { target: 'main', from: at(120), to: at(0), steps: [], truncated: false }
  const responder = new PeekResponder(target => target === 'main' ? steps : null, async (...args) => { answers.push(args); return { status: 200, json: {} } })
  const observation = programRecord({ state: 'idle' }, {}).observation
  const peek = [{ id: 'p1', target: 'main', minutes: 2 },{ id: 'p2', target: 'outsider', minutes: 2 }]
  const sender = new ObservationPut({ agent: 'me', on: () => true, log() {}, exception() {},
    put: async () => ({ status: 200, json: ++reports === 1 ? { data: { name: 'me' }, peek, peek_again_s: .15 } : {} }), peek: r => responder.answer(r),
    refresh: () => sender.update(observation) }, { heartbeatMs: 10_000 })
  try {
    sender.update(observation)
    expect(await until(() => reports === 2, 1900)).toBe(true)
    await responder.answer(peek)
    expect(answers).toEqual([['PUT','/v1/peek/p1',{ steps },5000]])
  } finally { sender.stop() }
})
test('real connector exposes watch through MCP and publishes its local verdict and peek via the same observation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'watch-daemon-')), sid = 'watch-fixture', api = startBotApiMock()
  writeFileSync(join(root, 'identity'), 'mesh_' + 'test'.repeat(10))
  const puts: any[] = []
  let requested = false, lastObservation: any = null
  const fake = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const path = new URL(req.url).pathname
    if (path.endsWith('/observation')) {
      const o = await req.json() as any
      lastObservation = o
      if (o.verdict?.kind === 'idle') { requested = true; return Response.json({ peek: [{ id: 'p', target: 'main', minutes: 2 }] }) }
    }
    if (path.endsWith('/peek/p')) puts.push(await req.json())
    if (path.endsWith('/status')) return Response.json({ agents: members })
    return Response.json({})
  } })
  let daemon
  try {
    daemon = await startTgDaemon(api, root, 111, { GENESIS_LANES: '0', ONSEN_RECORD: '1', ONSEN_BASE: String(fake.url).replace(/\/$/, ''),
      ONSEN_CREDENTIAL_FILE: join(root,'identity'), ONSEN_VERDICT: '*', ONSEN_OBSERVATION: '*', ONSEN_PEER_LOOKUP: '0', ONSEN_REGISTRY_CLI: '0' })
    const reg = join(daemon.home,'.claude','sessions'), project = join(daemon.home,'.claude','projects',daemon.ws.replace(/[^a-zA-Z0-9]/g,'-'))
    mkdirSync(reg, { recursive: true }); mkdirSync(project, { recursive: true })
    writeFileSync(join(project,sid+'.jsonl'), JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text: '完成檢查' }] } })+'\n')
    writeFileSync(join(reg,process.pid+'.json'), JSON.stringify({ sessionId: sid, pid: process.pid, cwd: daemon.ws, status: 'idle', kind: 'interactive', procStart: osProcStart(process.pid), startedAt: Date.now()-10000 }))
    const client = await daemon.client()
    if (!await until(() => requested && puts.length === 1, 8_000)) {
      const h: any = await fetch('http://127.0.0.1:'+daemon.port+'/healthz').then(r => r.json())
      throw Error(JSON.stringify({ state: h.onsen?.status?.state, kind: h.verdict?.kind, reported: lastObservation?.verdict?.kind,
        sid: lastObservation?.main_session_id, sent: h.onsen?.status?.put?.sent, requested, puts: puts.length }))
    }
    expect(puts[0].steps.steps[0].text).toBe('完成檢查')
    const h: any = await fetch('http://127.0.0.1:'+daemon.port+'/healthz').then(r => r.json())
    expect(h.verdict.kind).toBe('idle'); expect(h.onsen.status.verdict).toEqual(h.verdict)
    expect((await client.listTools()).tools.some(t => t.name === 'watch')).toBe(true)
    expect((await daemon.call('watch', {})).text).toContain('themis　工具逾時')
    expect((await daemon.call('watch', { minutes: 2 })).text).toContain('完成檢查')
  } finally { await daemon?.stop(); api.stop(); fake.stop(true) }
}, 25_000)

test('local health computes a verdict with Onsen recording disabled', async () => {
  const api = startBotApiMock(), root = mkdtempSync(join(tmpdir(), 'watch-local-'))
  let daemon
  try {
    daemon = await startTgDaemon(api, root, 111, { GENESIS_LANES: '0', ONSEN_RECORD: '0', ONSEN_BASE: 'http://127.0.0.1:1',
      ONSEN_CREDENTIAL_FILE: join(root, 'unused'), ONSEN_PEER_LOOKUP: '0' })
    const reg = join(daemon.home, '.claude', 'sessions')
    mkdirSync(reg, { recursive: true })
    writeFileSync(join(reg,process.pid+'.json'), JSON.stringify({ sessionId: 'local-main', pid: process.pid, cwd: daemon.ws,
      status: 'idle', kind: 'interactive', procStart: osProcStart(process.pid), startedAt: Date.now() - 1000 }))
    await daemon.client()
    const health: any = await fetch('http://127.0.0.1:' + daemon.port + '/healthz').then(r => r.json())
    expect(health.verdict).toMatchObject({ kind: 'idle', level: 0 })
    expect(health.onsen.status).toBeUndefined()
  } finally { await daemon?.stop(); api.stop() }
}, 20_000)

test('a pending peek can actually expire or finish on a later watch without opening another request', async () => {
  let posts = 0, state = 'pending', clock = now
  const watch = new Watch({ ...options, now: () => clock, request: async (method, path) => {
    if (method === 'POST') return { status: 201, json: { id: ++posts } }
    return { status: 200, json: { state, steps: { target: 'main', from: at(120), to: at(0), steps: [], truncated: false } } }
  } })
  const args = { member: 'themis', minutes: 2 }
  const callers = await Promise.all([watch.call(args), watch.call(args)])
  expect(callers.every(text => text.includes('相同參數'))).toBe(true); expect(posts).toBe(1)
  clock += 120_000; state = 'expired'
  expect(await watch.call(args)).toBe('themis 的常駐程式沒有回應（版本太舊或不在線）。'); expect(posts).toBe(1)
  state = 'pending'; await watch.call(args); state = 'done'
  expect(await watch.call(args)).toContain('themis／main'); expect(posts).toBe(2)
})
