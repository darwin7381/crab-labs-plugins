import { afterEach, test, expect } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChildrenReader } from './children-view.ts'
import { ObservationPut } from './onsen-observation.ts'
import { osProcStart } from './onsen-status.ts'
import { programRecord } from './screen-status.ts'
import { Watch, PeekResponder } from './watch-tool.ts'
import { tgDaemonFixture, until } from './test-fixtures/tg-daemon.ts'
import { startBotApiMock } from './test-fixtures/tg-bot-api-mock.ts'

const startTgDaemon = tgDaemonFixture(afterEach)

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
const ok = (json: unknown) => ({ status: 200, json })
const missing = { status: 404, json: {} }
const area = () => members.map(m => ({ ...m, reported_at: at(12) }))
test('WO-227: watch includes my sent routes only on request and respects the selected recipient', async () => {
  const note = 'mesh 17 → iris｜分流：已交主線，併批（對話線已停止）'
  const seen: unknown[] = []
  const watch = new Watch({ ...options, request: async () => ok({ members: area() }),
    sentRoutes: async names => { seen.push(names); return [note] } })
  await watch.snapshot({})
  expect(seen).toEqual([])
  expect(await watch.call({ who: 'iris' })).toContain(note)
  expect(JSON.parse(await watch.call({ who: 'iris', format: 'json' })).deliveries).toEqual([note])
  expect(seen).toEqual([['iris'], ['iris']])
})
test('batch resolves one or three names by id, nickname, case and unique prefix, keeping close candidates beside valid answers', async () => {
  const seen: string[] = []
  const watch = new Watch({ ...options, request: async (_,p) => {
    seen.push(p)
    return ok({ members: area(), names: { themis: ['大師','天秤'], iris: ['花神','虹'], atlas: ['大力神'] } })
  } })
  const json = async (args: any) => JSON.parse(await watch.call({ ...args, format: 'json' }))
  const all = await json({ who: ['IRIS','天秤','atl'] })
  expect(seen).toHaveLength(1); expect(new URL(seen[0]!, 'http://local').searchParams.get('who')).toBe('IRIS,天秤,atl')
  expect(Object.keys(all)).toEqual(['v','asked_at','members','mine','unknown','left_out'])
  expect(all.members.map((m: any) => m.id)).toEqual(['themis','iris','atlas'])
  expect((await json({ who: '虹' })).members[0].id).toBe('iris')
  expect(await json({ member: '虹' })).toEqual(await json({ who: '虹' }))
  const mixed = await json({ who: ['大','iris','tq'] })
  expect(mixed.members.map((m: any) => m.id)).toEqual(['iris'])
  expect(mixed.unknown[0].close.sort()).toEqual(['atlas','themis']); expect(mixed.unknown[1].close).toContain('themis')
  expect(await watch.sessionLine()).toContain('下屬')
})
test('counts, stale and quota visibility, only problems, line budget and matching JSON page', async () => {
  const rows = area()
  rows[1]!.reported_at = at(121)
  const watch = new Watch({ ...options, request: async () => ok({ members: rows }) })
  const old = process.env.QUOTA_TEXT_AGENTS
  try {
    process.env.QUOTA_TEXT_AGENTS = ''
    const lines = (await watch.call({})).split('\n')
    expect(lines[0]).toBe('3 位：2 位要看、1 位額度受限、0 位正常；資料最舊 2 分前')
    expect(lines[1]).toContain('themis　工具逾時'); expect(lines[2]).toContain('（2 分鐘沒回報）')
    expect(lines[3]).toStartWith('atlas　額度受限'); expect(lines.join('')).not.toContain('17:00')
    expect(await watch.call({ format: 'json' })).not.toContain('17:00')
    expect(await watch.call({ only: 'problems' })).not.toContain('atlas')
    expect((await watch.call({ limit: 3 })).split('\n')).toHaveLength(3)
    const limited = await watch.reply({ limit: 3 }); expect(limited.json.left_out).toBe(2)
    expect(limited.json.members.map(m => m.id)).toEqual(['themis']); expect(limited.text).toContain('省略 2 行')
    process.env.QUOTA_TEXT_AGENTS = 'nestor'
    expect(await watch.call({ who: 'atlas' })).toContain('至 17:00')
    expect(await watch.call({ who: 'atlas', format: 'json' })).toContain('至 17:00')
  } finally { if (old === undefined) delete process.env.QUOTA_TEXT_AGENTS; else process.env.QUOTA_TEXT_AGENTS = old }
})
test('equal severity and the oldest queue items are sorted by instant across RFC 3339 offsets', async () => {
  const earlier = '2026-12-11T12:00:00+08:00', later = '2026-12-11T07:00:00Z'
  const member = (id: string, since: string) => ({ id, since, state: 'idle', reported_at: at(0),
    queue: { items: [{ at: later, preview: 'later' },{ at: earlier, preview: 'earlier' }] } })
  const watch = new Watch({ ...options, request: async () => ok({ members: [member('b',later),member('a',earlier)] }) })
  const { json } = await watch.reply({ detail: true })
  expect(json.members.map(m => m.id)).toEqual(['a','b'])
  expect(json.members[0]!.queue.items.map(q => q.preview)).toEqual(['earlier','later'])
})
test('legacy 404 uses the desk and the public roster, checking status authority before rendering private data', async () => {
  const requests: string[] = []
  const card = { name: 'themis', display_name: '大師', status: { background: { agent_details: [child] }, queue: { pending: 1, items: [{ at: at(30), preview: '私有' }] },
    sessions: [{ id: 'lane.1', kind: 'lane', activity: 'running' }], work: { focus: '工作焦點' }, reported_at: at(10) } }
  const peer = { ...card, name: 'peer', display_name: '同伴' }
  const watch = new Watch({ ...options, request: async (_,p) => {
    requests.push(p)
    if (p.startsWith('/v1/watch')) return missing
    if (p === '/v1/members?limit=100') return ok({ items: [card,peer] })
    if (p === '/v1/members/themis') return ok({ data: card })
    if (p === '/status?agent=*') return ok({ agents: members })
    if (p.includes('history=')) return ok({ agents: [{ ...members[2], history: [{ at: at(100), state: 'busy' }] }] })
    return { status: 403, json: {} }
  } })
  const text = await watch.call({ who: '大師', detail: true })
  for (const v of ['工作中','工具逾時','上層 main','15:58 開始','Read queue.ts','lane.1','私有','工作焦點']) expect(text).toContain(v)
  const reduced = await watch.call({ who: '同伴', detail: true, format: 'json' })
  expect(reduced).not.toMatch(/核對佇列|私有|工作焦點|lane\.1/)
  expect(JSON.parse(reduced).members[0].queue.pending).toBe(1)
  expect(await watch.call({ who: 'themis', since: '2h' })).toContain('  15:58　工作中')   // a history line: the hour, not the raw ISO string
  expect(requests.some(p => p.includes('since=2026-12-11T06'))).toBe(true)
  expect(requests).not.toContain('/v1/members/peer')
})
test('legacy: a name on a later page of the member list is found, and a member the list does not carry is read from its own card', async () => {
  const requests: string[] = []
  const row = (name: string, display_name: string) => ({ name, display_name, status: { rollup: { activity: 'running' }, queue: { pending: 2 }, reported_at: at(5) } })
  const watch = new Watch({ ...options, request: async (_,p) => {
    requests.push(p)
    if (p.startsWith('/v1/watch')) return missing
    if (p === '/v1/members?limit=100') return ok({ items: [row('alpha','甲')], next_cursor: 'c2' })
    if (p === '/v1/members?limit=100&cursor=c2') return ok({ items: [row('zeta','乙')], next_cursor: null })
    if (p === '/v1/members/ghost') return ok({ data: row('ghost','丙') })
    return { status: 403, json: {} }
  } })
  const later = await watch.call({ who: '乙' })
  expect(later).toContain('zeta')
  expect(later).not.toContain('狀態未明')
  expect(later).toContain('0 位要看')
  expect(requests).toContain('/v1/members?limit=100&cursor=c2')
  expect(requests).not.toContain('/v1/members/zeta')
  const unlisted = JSON.parse(await watch.call({ who: 'ghost', format: 'json' }))
  expect(unlisted.unknown).toEqual([{ asked: 'ghost', close: [] }])
  // the organisation chart knows 「丙」 is ghost: asked by that name, its own card is read; private fields stay out (not a reader)
  const dir = mkdtempSync(join(tmpdir(), 'org-')), before = process.env.ORG_CHART_PATH
  writeFileSync(join(dir, 'ORG-CHART.md'), '| **丙**（mesh id `ghost`） | x |\n')
  process.env.ORG_CHART_PATH = join(dir, 'ORG-CHART.md')
  try {
    const named = await watch.call({ who: '丙' })
    expect(named).toContain('ghost')
    expect(named).not.toContain('狀態未明')
    expect(named).toContain('佇列 2')
    expect(requests).toContain('/v1/members/ghost')
  } finally { if (before === undefined) delete process.env.ORG_CHART_PATH; else process.env.ORG_CHART_PATH = before }
})
test('the work line labels its parts, is absent when the block is empty, and long spans read in hours and days', async () => {
  const { duration } = await import('./watch-view.ts')
  expect([59, 60, 3599, 3600, 11100, 86400, 187200].map(duration)).toEqual(['59 秒', '1 分', '59 分', '1 小時', '3 小時 5 分', '1 天', '2 天 4 小時'])
  const base = { name: 'themis', status: { rollup: { activity: 'running' }, queue: { pending: 0 }, reported_at: at(5) } }
  const serve = (work: unknown) => new Watch({ ...options, request: async (_,p) => p.startsWith('/v1/watch') ? missing
    : p === '/status?agent=*' ? ok({ agents: [{ agent: 'themis', state: 'busy', work }] }) : p === '/v1/members/themis' ? ok({ data: base }) : { status: 403, json: {} } })
  const full = await serve({ model: 'claude-x', context_tokens: 8931, session_started_at: at(7200), session_start: 'clear', focus: '盤後對帳\n核對兩筆差額',
    tasks: { open: 2, in_progress: ['核對成交回報'] }, commitments: [{ id: 'cm-1', who: 'kairos', what: '交付差額明細', due: at(-3600) }] }).call({ who: 'themis', detail: true })
  expect(full).toContain('  工作　claude-x　脈絡 8,931 tokens　這一段 14:00 起（清空後）　焦點：盤後對帳 核對兩筆差額　待辦 2 件，進行中：核對成交回報')
  expect(full).toContain('  承諾　cm-1　對 kairos　交付差額明細　期限 17:00')
  const empty = await serve({ model: null, context_tokens: null, session_started_at: null, session_start: null, focus: null, tasks: null, commitments: [] }).call({ who: 'themis', detail: true })
  expect(empty).not.toContain('工作　')
  expect(empty.split('\n').some(l => l.trim() === '工作')).toBe(false)
})
test('watch keeps numeric input and output usage for local and full remote rows only', async () => {
  const tokens = { in: 12345, out: 0, private: 'not-visible' }
  const watch = new Watch({ ...options, children: () => ({ ...options.children(), children: [{ ...child, tokens }] }),
    request: async () => ok({ members: [{ agent: 'iris', rows: [
      { ...child, tokens }, { ...child, id: 'bad', tokens: { in: -1, out: 12 } }, { ...child, id: 'partial', tokens: { in: 1 } }] },
      { agent: 'eve', reduced: true, rows: [{ ...child, tokens }] }] }) })
  for (const who of ['nestor', 'iris']) {
    const args = { who, detail: true }, text = await watch.call(args)
    expect(text).toContain('用量 入 12,345／出 0')
    expect(text.match(/用量/g)).toHaveLength(1)
    const json = JSON.parse(await watch.call({ ...args, format: 'json' }))
    expect(json.members[0].rows[0].tokens).toEqual({ in: 12345, out: 0 })
    expect(JSON.stringify(json)).not.toContain('not-visible')
  }
  expect(await watch.call({ who: 'eve', detail: true, format: 'json' })).not.toContain('12345')
})
test('watch marks overdue commitments in whole minutes, leaving current and missing deadlines alone', async () => {
  const commitments = [at(465), at(0), at(-60), null, 'invalid'].map((due, i) => ({ id: 'cm-' + i, who: 'Joey', what: '週報', due }))
  const watch = new Watch({ ...options, localStatus: () => ({ work: { commitments } }) })
  const out = await watch.call({ who: 'nestor', detail: true })
  expect(out).toContain('期限 15:52　逾時 7 分')
  expect(out.match(/逾時/g)).toHaveLength(1)
})
test('mine: the workspace\'s own Codex jobs and background commands are listed with its sub-agents; a runner\'s job for someone else is not', async () => {
  const job = { id: 'task-1', kind: 'job', title: 'Codex rescue：寫分析工具', parent: 'main', state: 'running', started_at: at(60), last_activity_at: at(3),
    doing: { kind: 'tool', tool: 'codex', what: 'verifying' } }
  const shell = { id: 'b-1', kind: 'shell', title: '跑回測', parent: 'main', state: 'running', started_at: at(30), last_activity_at: at(1) }
  const runner = { name: 'codex', status: { reported_at: at(2), background: { agent_details: [
    { id: 'r1', kind: 'job', for: 'nestor', state: 'running', description: '給 nestor 的', last_activity_at: at(4) },
    { id: 'r2', kind: 'job', for: 'iris', state: 'running', description: '給別人的', last_activity_at: at(4) }] } } }
  const watch = new Watch({ ...options, children: () => ({ children: [child, job, shell], running: 1, read_at: at(0), truncated: false }) as any,
    request: async (_,p) => p.startsWith('/v1/watch') ? missing : p.startsWith('/v1/members?') ? ok({ items: [runner] }) : { status: 403, json: {} } })
  const text = await watch.call({ mine: true })
  expect(text.split('\n')[0]).toBe('自己交辦 4 件')
  for (const v of ['核對佇列', 'Codex rescue：寫分析工具', '跑回測', '給 nestor 的']) expect(text).toContain(v)
  expect(text).not.toContain('給別人的')
})
test('a row keeps its short code when another call lists fewer of the member\'s rows', async () => {
  const two = [child, { ...child, id: 'b9', title: '第二件' }]
  let rows: any[] = two
  const watch = new Watch({ ...options, children: () => ({ children: rows, running: rows.length, read_at: at(0), truncated: false }) as any })
  const first = await watch.call({ who: 'nestor', detail: true })
  expect(first).toContain('#1　核對佇列'); expect(first).toContain('#2　第二件')
  rows = [two[0]]                                   // a view of the same member without the second row
  await watch.call({ who: 'nestor', detail: true })
  rows = [...two, { ...child, id: 'c3', title: '第三件' }]
  const later = await watch.call({ who: 'nestor', detail: true })
  expect(later).toContain('#1　核對佇列'); expect(later).toContain('#2　第二件'); expect(later).toContain('#3　第三件')
})
test('404 and a forbidden wildcard fall back to self; an unconnected daemon reads local children', async () => {
  const requests: string[] = []
  const watch = new Watch({ ...options, request: async (_,p) => {
    requests.push(p); return p === '/v1/watch' ? missing : p.endsWith('*') ? { status: 403, json: {} } : ok({ agents: [{ agent: 'nestor', state: 'idle' }] })
  } })
  expect(await watch.call({})).toContain('nestor　閒置')
  expect(requests).toEqual(['/v1/watch','/status?agent=*','/status?agent=nestor'])
  expect(await new Watch(options).call({ mine: true })).toContain('核對佇列')
})
test('short handles survive reorder and retirement, both forms select the same opaque peek id', async () => {
  let rows = [child, { ...child, id: 'b8', title: '二號' }], posted = ''
  const watch = new Watch({ ...options, request: async (method,path,body) => {
    if (path.startsWith('/v1/watch')) return ok({ members: [{ agent: 'themis', background: { agent_details: rows } }], names: { themis: ['大師'] } })
    if (method === 'POST') { posted = (body as any).target; return ok({ id: 'peek' }) }
    return ok({ state: 'done', steps: { target: posted, steps: [], from: at(60), to: at(0) } })
  } })
  expect(await watch.call({ who: 'themis', detail: true })).toContain('#2　二號')
  rows.reverse()
  expect(await watch.call({ who: '大師', detail: true })).toContain('#2　二號')
  for (const arg of [{ target: '大師#2' }, { who: 'themis', target: '#2' }]) {
    expect(await watch.call({ ...arg, minutes: 2 })).toContain('大師／b8'); expect(posted).toBe('b8')
  }
  rows = [{ ...child, id: 'c9', title: '新來的' }]
  expect(await watch.call({ who: 'themis', detail: true })).toContain('#3　新來的')
  expect(await watch.call({ who: 'themis', target: '#2', minutes: 1 })).toContain('找不到')
})
test('mine returns local rows and only jobs launched for self', async () => {
  const jobs = ['nestor','other'].map(name => ({ id: name + '-job', kind: 'job', for: name, state: 'running' }))
  const watch = new Watch({ ...options, request: async () => ok({ members: [{ agent: 'runner', background: { agent_details: [...jobs,child] } }] }) })
  const { json, text } = await watch.reply({ mine: true })
  expect(json.mine.map(row => row.id)).toEqual(['a7','nestor-job']); expect(json.members).toEqual([])
  expect(text).not.toContain('other-job')
})
test('changed compares row states, verdict, state and queue across calls and restarts, independently per caller', async () => {
  const dir = mkdtempSync(join(tmpdir(),'watch-cursor-')), rows: any[] = area()
  const make = () => new Watch({ ...options, stateDir: dir, request: async () => ok({ members: rows }) })
  const first = make()
  await first.call({},'one')
  rows[2].background.agent_details = [{ ...child, state: 'finished' }]
  const diff = await first.reply({ changed: true },'one')
  expect(diff.json.members.map(m => m.id)).toEqual(['themis']); expect(diff.text).toContain('其餘 2 位沒有變化')
  rows[1].reported_at = at(1)
  expect((await make().reply({ changed: true },'one')).json.members).toEqual([])
  expect((await make().reply({ changed: true },'two')).json.members).toHaveLength(3)
  expect(readFileSync(join(dir,'watch-cursor.json'),'utf8')).not.toContain('核對佇列')
})
test('a short page does not advance unseen cursors, and qualified handles also work in a batch', async () => {
  const watch = new Watch({ ...options, request: async (method,path) => {
    if (path.startsWith('/v1/watch')) return ok({ members: [{ ...members[2], reported_at: at(2), background: { agent_details: [child] } },...area().slice(0,2)], names: { themis: ['大師'] } })
    return method === 'POST' ? ok({ id: 'p' }) : ok({ state: 'done', steps: { target: 'a7', steps: [], from: at(60), to: at(0) } })
  } })
  expect((await watch.reply({ limit: 3 })).json.members.map(m => m.id)).toEqual(['themis'])
  expect((await watch.reply({ changed: true })).json.members.map(m => m.id)).toEqual(['iris','atlas'])
  const seen = await watch.reply({ who: ['大師','iris'], target: '大師#1', minutes: 2 })
  expect(seen.json.members.find(m => m.id === 'themis')?.steps?.target).toBe('a7')
  expect(seen.json.members.find(m => m.id === 'iris')?.steps).toBeNull()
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
    if (p.startsWith('/v1/watch')) return ok({ members: [members[2]] })
    seen.push([m,p,body,timeout])
    if (m === fail) return { status: 403, json: {} }
    return m === 'POST' ? { status: 201, json: { id: 'peek-1' } } : { status: 200, json: { state, steps: {
      target: 'lane.1', from: at(120), to: at(0), steps: [{ kind: 'thinking', at: at(10) }], truncated: false } } }
  } })
  const args = { member: 'themis', minutes: 2, target: 'lane.1' }
  expect(await watch.call({ ...args, minutse: 1 })).toContain('不是參數'); expect(seen).toEqual([])
  expect(await watch.call(args)).toContain('themis／lane.1')
  expect(seen).toEqual([['POST','/v1/members/themis/peek',{ target: 'lane.1', minutes: 2 },5000],['GET','/v1/peek/peek-1?wait=25',undefined,26000]])
  state = 'expired'; expect(await watch.call(args)).toContain('themis 的常駐程式沒有回應（版本太舊或不在線）。')
  state = 'pending'; expect(await watch.call(args)).toContain('仍未回覆')
  for (fail of ['GET','POST']) expect(await watch.call(args)).toContain('你沒有權限查看 themis 的明細。')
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
    if (path.endsWith('/v1/watch')) return Response.json({ members: area() })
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
    if (path.startsWith('/v1/watch')) return ok({ members: [members[2]] })
    if (method === 'POST') return { status: 201, json: { id: ++posts } }
    return { status: 200, json: { state, steps: { target: 'main', from: at(120), to: at(0), steps: [], truncated: false } } }
  } })
  const args = { member: 'themis', minutes: 2 }
  const callers = await Promise.all([watch.call(args), watch.call(args)])
  expect(callers.every(text => text.includes('相同參數'))).toBe(true); expect(posts).toBe(1)
  clock += 120_000; state = 'expired'
  expect(await watch.call(args)).toContain('themis 的常駐程式沒有回應（版本太舊或不在線）。'); expect(posts).toBe(1)
  state = 'pending'; await watch.call(args); state = 'done'
  expect(await watch.call(args)).toContain('themis／main'); expect(posts).toBe(2)
})

test('screen shell and monitor counts distinguish partial details and an unfinished cold scan', async () => {
  const watch = new Watch({ agent: 'self', transcript: () => null,
    localStatus: () => ({ background: { shells: 2, monitors: 3 } }),
    children: () => ({ running: 0, shells_scanning: true, shells_history_limited: true,
      children: [{ id: 's', kind: 'shell', state: 'running' } as any], truncated: false, read_at: new Date().toISOString() }) })
  const text = await watch.call({ who: 'self' })
  expect(text).toContain('背景指令 2（1 個有明細）'); expect(text).toContain('監看 3')
  expect(text).toContain('背景指令讀取中'); expect(text).toContain('64 MB')
  const mine = await watch.call({ mine: true })
  expect(mine).toContain('背景指令讀取中'); expect(mine).toContain('64 MB')
  watch.d.localStatus = () => ({ background: { shells: 1, monitors: 0 } })
  const equal = await watch.call({ who: 'self' })
  expect(equal).toContain('背景指令 1'); expect(equal).not.toContain('個有明細'); expect(equal).not.toContain('監看')
})

for (const error of ['peek_unavailable', {code: 'peek_unavailable'}]) test('peek_unavailable (' + typeof error + ') is printed immediately and opens no long poll', async () => {
  const paths: string[] = []
  const watch = new Watch({ agent: 'self', children: () => null, transcript: () => null, localStatus: () => ({}),
    request: async (method, path) => {
      paths.push(method + ' ' + path)
      return method === 'POST' ? { status: 409, json: { error, why: 'offline' } } :
        { status: 200, json: { data: { members: [{ id: 'peer', full: true }] } } }
    } })
  expect(await watch.call({ who: 'peer', minutes: 3 })).toContain('對方的常駐程式太舊／不在線，看不了最近幾分鐘')
  expect(paths.filter(p => p.startsWith('GET /v1/peek/'))).toEqual([])
})

test('mine with who receives the named member and a reduced commissioned row from a different member; own rows stay local', async () => {
  const calls: string[] = []
  const jobs = [{ id: 'work', kind: 'lane', for: 'nestor', description: '核對成交', state: 'finished', model: 'm',
    started_at: at(90), last_activity_at: at(10), quiet_s: 10, last_tool: { name: 'Read', at: at(10) },
    what: 'reports.csv', result: '交'.repeat(270), parent: 'private-parent' },
    { id: 'another', kind: 'job', for: 'other', description: 'private-work', state: 'running' }]
  const localJob = { ...child, id: 'local-codex', kind: 'job' }
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    const u = new URL(req.url); calls.push(u.pathname + u.search)
    return Response.json({ data: { members: [
      { id: 'desk', full: true, state: 'idle', reported_at: at(1) },
      { agent: 'runner', state: 'busy', since: at(90), verdict: null, queue: { pending: 0 }, reported_s_ago: 0, background: { agent_details: jobs } },
      { id: 'nestor', full: true, background: { agent_details: [{ id: 'stale-remote', kind: 'job', for: 'nestor' }] } },
    ] } })
  } })
  try {
    const watch = new Watch({ ...options, children: () => ({ children: [localJob], running: 0, read_at: at(0), truncated: false }) as any,
      request: async (_, path) => { const res = await fetch(server.url.origin + path); return { status: res.status, json: await res.json() } } })
    const snap = await watch.snapshot({ who: ['desk','nestor'], mine: true })
    expect(calls).toEqual(['/v1/watch?who=desk%2Cnestor&mine=1'])
    expect(snap.members.map(m => m.id).sort()).toEqual(['desk','nestor','runner'])
    expect(snap.members.find(m => m.id === 'runner')?.reduced).toBe(true)
    expect(snap.mine.map(r => r.id)).toEqual(['local-codex','work'])
    expect(snap.mine[1]).toMatchObject({ member: 'runner', kind: 'lane', for: 'nestor', title: '核對成交', state: 'finished',
      doing: 'Read', what: 'reports.csv', last_text: '交'.repeat(270), quiet_s: 10, parent: null })
    expect(JSON.stringify(snap.mine)).not.toMatch(/private-|stale-remote|another/)
  } finally { server.stop(true) }
})

for (const status of [400,404]) test('mine scans legacy member cards on HTTP ' + status + ' and leaves the desk out without who', async () => {
  const paths: string[] = []
  const watch = new Watch({ ...options, request: async (_,path) => {
    paths.push(path)
    if (path.startsWith('/v1/watch')) return { status, json: {} }
    if (path === '/status?agent=*') return ok({ agents: [{ agent: 'desk', state: 'idle' }] })
    if (path.startsWith('/v1/members?')) return ok({ data: { items: [{ id: 'runner', status: { background: { agent_details: [
      { id: 'mine', kind: 'shell', for: 'nestor', state: 'running', description: 'owned' },
      { id: 'theirs', kind: 'job', for: 'other', state: 'finished' }] } } }] } })
    return { status: 403, json: {} }
  } })
  const snap = await watch.snapshot({ mine: true })
  expect(snap.members.map(m => m.id)).toEqual(['runner'])
  expect(snap.mine.map(r => r.id)).toEqual(['a7','mine'])
  expect(paths).not.toContain('/v1/members/desk')
  const combined = await watch.snapshot({ who: 'desk', mine: true })
  expect(combined.members.map(m => m.id).sort()).toEqual(['desk','runner'])
})

test('row starts use the Taipei date on another day and only the time on the current day, including mine', async () => {
  const clock = Date.parse('2026-12-11T17:00:00Z') // Dec 12 at 01:00 in Taipei
  const rows = [{ ...child, started_at: '2026-12-11T02:56:00Z' }, { ...child, id: 'today', started_at: '2026-12-11T16:01:00Z' }]
  const watch = new Watch({ ...options, now: () => clock, children: () => ({ children: rows as any, running: 2, read_at: new Date(clock).toISOString(), truncated: false }) })
  for (const args of [{ who: 'nestor', detail: true }, { mine: true }]) {
    const text = await watch.call(args)
    expect(text).toContain('12-11 10:56 開始'); expect(text).toContain('00:01 開始'); expect(text).not.toContain('12-12 00:01')
  }
})

test('context and refusals are visible in full and reduced watch cards, with only the allowed session fields', async () => {
  const iso = '2026-12-13T08:13:00.000Z', now = Date.parse(iso)
  const work = { model: 'claude-fixture', context_tokens: 820000, context_limit: 1000000, context_pct: 82,
    context_at: iso, compactions: { count: 6, last_at: iso, last_trigger: 'auto', last_pre_tokens: 968224, last_post_tokens: 19401 },
    session_start: 'clear', session_start_by: 'nestor', session_started_at: iso, focus: 'fixture-private', seven_day_pct: null }
  const blocker = { reason: 'model_refused', count: 2, since: iso, last_at: iso, category: 'reasoning_extraction',
    summary: 'fixture-private-summary', apiRefusalExplanation: 'fixture-private-explanation', requestId: 'fixture-private-id' }
  const card = { id: 'desk', reported_at: iso, state: 'idle', sessions: [{ kind: 'main', id: 'main', work, blockers: [blocker] }] }
  for (const reduced of [false, true]) {
    const raw = reduced ? { id: 'desk', reduced, reported_at: iso, ...work, blockers: [blocker] } : card
    const watch = new Watch({ agent: 'self', localStatus: () => ({}), children: () => null, transcript: () => null, now: () => now,
      request: async () => ({ status: 200, json: { data: { members: [raw] } } }) })
    const out = await watch.reply({ who: 'desk', detail: true, only: 'problems' })
    expect(out.text.split('\n')[1]).toStartWith('⛔ 被模型擋下 2 次 16:13')
    expect(out.text).toContain('ctx 82%')
    if (!reduced) expect(out.text).toContain('context 820k／1M（82%，16:13）　壓縮 6 次（最近 12-13 16:13，auto 968k→19k）　開始：clear（nestor 16:13）')
    const bytes = JSON.stringify(out)
    expect(bytes).not.toMatch(/seven_day_pct|apiRefusalExplanation|requestId|fixture-private-(?:summary|explanation|id)/)
    if (reduced) expect(bytes).not.toContain('fixture-private')
    expect(out.json.members[0]?.sessions[0]?.blockers[0]?.count).toBe(2)
  }
  const watch = new Watch({ agent: 'desk', localStatus: () => ({ ...card, sessions: [{ ...card.sessions[0],
    work: { ...work, context_pct: null } }] }), children: () => null, transcript: () => null })
  expect(await watch.call({ who: 'desk', detail: true })).not.toMatch(/\d%/)
})

test('a partial watch card preserves the heartbeat zero and local child scans respect unavailable sources', async () => {
  const row = { agent: 'kot', state: 'idle', detail: { background: { agents: 0, agent_details: [] } },
    observation: { presence: 'online', background: { agents: null, agent_details: [] } } }
  const watch = new Watch({ ...options, request: async () => ok({ members: [row] }) })
  expect(await watch.call({ who: 'kot' })).toContain('子 agent 0 執行／0 異常')
  const local = new Watch({ ...options, children: () => ({ ...options.children(), running: 0, children: [] }),
    localStatus: () => ({ state: 'idle', background: { agents: null, agents_reason: 'transcript_missing', screen_reason: 'screen_unavailable' } }) })
  expect(await local.call({ who: 'nestor' })).toContain('子 agent：沒找到主對話紀錄')
  local.d.localStatus = () => ({ state: 'idle', background: { agents: 2, agents_reason: 'transcript_missing' } })
  expect(await local.call({ who: 'nestor' })).toContain('子 agent 2 執行／0 異常（沒找到主對話紀錄，依畫面計數）')
})
