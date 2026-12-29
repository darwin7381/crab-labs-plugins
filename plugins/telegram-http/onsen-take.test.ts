import { mainHookFields } from './test-fixtures/main-tool.ts'
import { PeerDeliveries } from './onsen-peer-deliveries.ts'
import { afterEach, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { fakeItems } from './test-fixtures/onsen-items.ts'
import { OnsenClient, roamerMember, scheduledResult, type MemberKind } from './onsen-client.ts'
import { OnsenInbox, OnsenPuller, switchOn } from './onsen-inbox.ts'
import { connectorId, deliveryMode, machineName, takeRefusal, TakeMode, takeModeActive } from './onsen-take.ts'
import { ItemPeek, itemRef, messageContext, mayTakeItem, roamerSessionId, type InboxItem } from './onsen-items.ts'
import { Claims } from './onsen-claims.ts'
import { ItemReceiver, type Outcome } from './onsen-receive.ts'
import { createMain, MAIN_IDLE_CONFIRM_MS, MAIN_STUCK_MS, toolSilenceMs, type MainApi, type MainEnv, type MainEvent, type MainWall } from './lanes-main.ts'
import { Journal } from './lanes-state.ts'
import { Registry, REGISTRY_SETTLE_MS } from './onsen-status.ts'

const clean: Array<() => void> = []
afterEach(() => { while (clean.length) clean.pop()!() })
async function until(ok: () => boolean, ms = 1500) {
  const end = Date.now() + ms
  while (!ok() && Date.now() < end) await Bun.sleep(5)
  expect(ok()).toBe(true)
}
function rig() {
  const f = fakeItems(), dir = mkdtempSync(join(tmpdir(), 'wo213-'))
  const logs: string[] = [], misses: string[] = [], deadlines: number[] = []
  const client = new OnsenClient({ dir, agent: 'adam', record: true, base: f.base, credential: () => 'test-member', log: (level, m) => logs.push(`[${level}] ${m}`) })
  const mode = new TakeMode('adam', client.request.bind(client), () => {}, line => logs.push(line), 'mac-mini')
  client.cfg.takingItems = () => mode.active
  const file = join(dir, 'claims.json')
  let main: MainApi | undefined
  const claims = new Claims(file, client, (id, outcome) => { misses.push(id); main?.offerMissed(id, outcome) }, () => {}, f.now, id => main?.unboundOutcome(id) ?? 'not_taken')
  client.watchItemReports(r => claims.replay(r), (...args) => claims.acknowledged(...args), (id, claim) => claims.completeMissingResult(id, claim))
  const receiver = new ItemReceiver(mode, claims, time => deadlines.push(time))
  clean.push(() => { mode.stop(); claims.stop(); client.stop(); f.stop(); rmSync(dir, { recursive: true, force: true }) })
  const outcomes = (id: string) => f.history.filter(r => r.item_id === id).map(r => r.body.outcome)
  return { f, client, mode, claims, file, receiver, dir, logs, misses, deadlines, outcomes, sync: () => client.syncNow(true),
    attach(m: MainApi) { main = m } }
}
test('boot cuts unbound and in-session claims once and replays a previously recorded completion', async () => {
  const r = rig()
  await r.mode.probe()
  const rows = ['unbound', 'in-turn', 'finished'].map(id => r.f.add(id))
  await r.receiver.receive(rows.map(row => itemRef(row)))
  r.claims.bind('in-turn', 'main', 'interrupted')
  r.claims.report('finished', 'completed')
  const restored = new Claims(r.file, r.client, () => {}, () => {}, r.f.now)
  r.client.watchItemReports(l => restored.replay(l), (...args) => restored.acknowledged(...args))
  restored.cutUnfinished()
  restored.cutUnfinished()
  await r.sync()
  expect(rows.map(row => r.outcomes(row.id))).toEqual([['cut'], ['in_session', 'cut'], ['completed']])
  restored.stop()
})

test('boot preserves the owed claim of a grouped reply until handoff_done', async () => {
  const r = rig()
  await r.mode.probe()
  const row = r.f.add('review')
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, 'main', 'cut-turn')
  r.claims.report(row.id, 'owed')
  const restored = new Claims(r.file, r.client, () => {}, () => {}, r.f.now)
  r.client.watchItemReports(l => restored.replay(l), (...args) => restored.acknowledged(...args))
  restored.cutUnfinished(new Set([row.id]))
  await r.sync()
  expect(r.outcomes(row.id)).toEqual(['in_session', 'owed'])
  expect(restored.report(row.id, 'completed')).toBe(true)
  await r.sync()
  expect(r.outcomes(row.id)).toEqual(['in_session', 'owed', 'completed'])
  restored.stop()
})

test('an incoming answer carries the original caller’s Call and remains deliverable after that Call ends', async () => {
  const r = rig()
  await r.mode.probe()
  const row = r.f.add('incoming-answer', 'call', { from: 'eve', call_id: '411', refs: [{ kind: 'call', value: '411' }],
    payload: { text: 'here is the answer', no_reply: true } })
  r.f.callLookups.set('411', { status: 200, state: 'completed' })
  await r.receiver.receive([itemRef(row)])
  expect(await r.claims.checkMainCall(row.id)).toBe('open')
  r.claims.bind(row.id, 'main', 'answer-turn')
  expect(r.claims.recordTurnResult(row.id, 'main', 'answer-turn', { outcome: 'ok' })).toBe(false)
  r.claims.report(row.id, 'completed')
  await r.sync()
  expect(row.state).toBe('completed')
  expect(r.f.calls.some(c => c.path.startsWith('/v1/calls/411'))).toBe(false)
})

test('an old pending completion without a receipt becomes owed and keeps renewing across restart', async () => {
  const r = rig()
  await r.mode.probe()
  const row = r.f.add('old-schedule', 'schedule')
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, 'main', 'old-turn')
  await r.sync()
  const prior = JSON.parse(readFileSync(r.file, 'utf8'))
  const old = prior.claims[row.id]
  old.last_outcome = 'completed'
  writeFileSync(r.file, JSON.stringify(prior))
  const key = JSON.stringify([row.id, old.claim_id])
  const body = { claim_id: old.claim_id, outcome: 'completed', at: new Date(r.f.now()).toISOString() }
  writeFileSync(join(r.dir, 'scheduled-results.json'), JSON.stringify({ [key]: { completion: { item_id: row.id, body, waitForResult: true } } }))
  const client = new OnsenClient(r.client.cfg)
  const restored = new Claims(r.file, client, () => {}, () => {}, r.f.now)
  client.watchItemReports(l => restored.replay(l), (...args) => restored.acknowledged(...args))
  restored.cutUnfinished()
  await client.syncNow(true)
  const expiry = row.claim!.expires_at
  for (let n = 0; n < 2; n++) {
    r.f.advance(15000)
    expect(restored.held()).toEqual([row.id])
    const result = await client.putBytes('/v1/members/adam/observation', Buffer.from(JSON.stringify({ connector: r.mode.connector, held_item_ids: restored.held() })),
      'application/json', 3000, { 'Idempotency-Key': 'observation-' + n })
    expect(result?.status).toBe(200)
    expect(Date.parse(row.claim!.expires_at)).toBeGreaterThan(Date.parse(expiry))
  }
  r.f.advance(16000)
  expect(row.state).toBe('claimed')
  expect(r.outcomes(row.id)).toEqual(['in_session', 'owed'])
  restored.stop(); client.stop()
})

async function mainRig(backoff = 300_000, onOffer = async () => true, restart?: (retryPid?: number) => Promise<void>, pid = 1051) {
  const r = rig()
  await r.mode.probe()
  const journal = new Journal(join(r.dir, 'state.jsonl')), offers: any[] = [], notices: string[] = []
  const sid = crypto.randomUUID()
  let oldPidAlive = true
  let member = 'idle', bg = 0, owes: boolean | string = false, wall: MainWall | null = null
  const restarts: string[] = []
  const writer = { write: (write: import('./onsen-item-writes.ts').ItemWrite) => { r.client.recordItemWrite(write); r.client.start() } }
  let legacyCopy = false
  const deliveries = new PeerDeliveries('adam', r.dir, console.warn)
  const env: MainEnv = { journal, peerDelivery: deliveries.delivered, agent: 'adam', takingItems: () => !legacyCopy && r.mode.active, writeItem: write => writer.write(write), writtenItemId: key => r.client.writtenItemId(key), itemReceiver: () => legacyCopy ? undefined : r.receiver, log: () => {}, offer: async n => { offers.push(n); return onOffer() },
    personRetryMs: backoff === 0 ? 0 : undefined, wallBackoff: () => backoff, registry: { mainForAdoption: () => null, backgroundAgents: () => bg },
    streamOpen: () => true, memberState: () => member, expectedSession: () => [sid], pidAlive: n => n !== pid || oldPidAlive, context: () => '', info: () => null,
    genChanged: () => {}, refused: () => {}, done: () => {}, undone: () => {},
    restartSession: async retryPid => { restarts.push(sid); await restart?.(retryPid); return sid }, tellJoey: (_s, rule) => notices.push(rule),
    mainOwed: ids => ids.filter(id => owes === true || owes === id).map(id => ({ id, from: 'joey', text: id, owes: ['reply'] })), usageWall: () => wall }
  const m = createMain(env)
  r.client.watchItemWrites(m.itemWriteSettled)
  m.initMain(); r.attach(m)
  const hook = (event: string, data: Partial<MainEvent> = {}) => m.mainEvent({ event, pid, session_id: sid, prompt_id: 'turn', ...mainHookFields(event, join(r.dir, 'main.jsonl')), ...data })
  await hook('SessionStart', { source: 'startup' })
  const enqueue = (row: InboxItem, old = false) => m.enqueue(row.kind === 'message' ? 'joey' : 'peer',
    { method: 'notifications/claude/channel', params: { content: row.payload.text, meta: { chat_id: '1', message_id: String(row.number), user: row.from } } },
    { event: row.id, fields: old ? {} : { onsen_items: [itemRef(row)], person_message_ids: row.message_id ? [row.message_id] : [] } })
  const bind = async (row: InboxItem, prompt = 'turn') => {
    const did = enqueue(row)
    await until(() => m.items(x => x.id === did)[0]?.state === 'offered')
    await hook('UserPromptSubmit', { dids: [did], prompt_id: prompt }); await r.sync()
    expect(r.outcomes(row.id)).toContain('in_session')
    return did
  }
  return { deliveries, useLegacyCopy(value: boolean) { legacyCopy = value }, ...r, writer, m, env, journal, offers, notices, restarts, hook, enqueue, bind, sid, oldPidExited() { oldPidAlive = false }, setWall(value: MainWall | null) { wall = value }, status(s: string, n = 0) { member = s; bg = n; r.claims.statusRecord(sid, s, () => bg, REGISTRY_SETTLE_MS) },
    owing(value: boolean | string) { owes = value } }
}

test('loopback list and detail match the captured 0.40.0 envelopes and add the S2 fields', async () => {
  const captured = (file: string) => JSON.parse(readFileSync(join(import.meta.dir, 'test-fixtures', 'onsen-0.40.0', file + '.json'), 'utf8'))
  const r = rig(), page = captured('list-completed'), empty = captured('list-waiting')
  expect(captured('list-cancelled').items).toEqual(empty.items)
  expect(page.items.filter((row: any) => row.session_id === 'main')).toHaveLength(34)
  for (const kind of ['message', 'control', 'call']) {
    const real = captured('detail-' + kind).data
    const row = r.f.add(kind, kind, { message_id: real.message_id, call_id: real.call_id })
    const result = (await r.client.request('GET', '/v1/items/' + row.id))!.json.data
    // Onsen 0.42.6 (WO-217) adds the sender's member kind to every Item.
    expect(Object.keys(result).sort()).toEqual([...Object.keys(real), 'note', 'payload', 'from_kind'].sort())
    expect(Object.keys(result.events[0]).sort()).toEqual(Object.keys(real.events[0]).sort())
    expect(result.takeable.now).toBe(true)
  }
  // No mail was captured. Settled 34 preserves the payload from the legacy mail push verbatim.
  const payload = { text: 'station ready', line: 'mail', logged: true, msg_id: 81 }
  const mail = r.f.add('mail', 'mail', { from: 'eve', mail_id: '81', payload })
  r.f.mode(409)
  const old = (await r.client.request('GET', '/inbox?after=0&limit=100'))!.json.items.find((it: any) => it.seq === mail.number)
  expect(old.payload).toEqual(payload)
  r.f.mode(200)
  const list = (await r.client.request('GET', r.mode.path + '?connector=mac-mini/adam'))!.json
  expect(Object.keys(list).sort()).toEqual([...Object.keys(empty), 'changed_after'].sort())
  for (const row of list.items) expect(Object.keys(row).sort()).toEqual([...Object.keys(page.items[0]), 'note', 'payload', 'from_kind'].sort())
  const detail = (await r.client.request('GET', '/v1/items/mail'))!.json.data
  const take = (await r.client.request('POST', r.mode.path + '/take', { connector: r.mode.connector, item_ids: ['mail'], limit: 1, wait: 0 },
    3000, { 'Idempotency-Key': 'mail-contract' }))!.json.data.items[0]
  for (const row of [list.items.find((it: any) => it.id === mail.id), detail, take])
    expect(row).toMatchObject({ kind: 'mail', mail_id: '81', note: null, payload: old.payload })
  expect(detail.events).toBeArray()
})

test('C4 a bare model error writes one resume; the normal peek takes it when due, with the WO-209 sentence', async () => {
  const r = await mainRig(250)
  await r.hook('UserPromptSubmit')
  const earliest = Date.now() + 250
  await r.hook('StopFailure', { error: 'overloaded' })
  const latest = Date.now() + 250
  await until(() => r.f.rows.size === 1)
  const row = [...r.f.rows.values()][0]!
  const writes = () => r.f.calls.filter(c => c.path === r.mode.path && c.body.kind === 'resume')
  expect(writes()).toHaveLength(1)
  expect(writes()[0]!.key).toBeTruthy()
  expect(row).toMatchObject({ kind: 'resume', session_id: 'main', state: 'waiting' })
  const due = Date.parse(row.not_before!)
  expect(due).toBeGreaterThanOrEqual(earliest)
  expect(due).toBeLessThanOrEqual(latest)
  const hhmm = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Taipei' }).format(due - 250)
  const sentence = `上一回合 ${hhmm}（台北）被打斷（模型回應錯誤 overloaded），接著做沒做完的；沒有要接的就直接結束這一回合。`
  expect(row.payload.text).toBe(sentence)
  const peek = new ItemPeek(r.mode, () => new Map(), async it => r.m.routeResume(itemRef(it), it.payload.text), () => true)
  clean.push(() => peek.stop())
  await peek.poll()
  await r.m.pump()
  expect(r.offers).toHaveLength(0)
  expect(r.f.calls.filter(c => c.path.endsWith('/take'))).toHaveLength(0)
  r.f.advance(due - r.f.now())
  await until(() => r.offers.length === 1)
  const { content, meta } = r.offers[0].params
  expect(content).toBe(sentence)
  expect(meta).toMatchObject({ chat_id: 'lanes', user: 'lanes', via: 'lanes', no_reply: 'true' })
  expect(row.state).toBe('claimed')
  await r.hook('UserPromptSubmit', { prompt_id: 'resume', dids: [meta.did] })
  await r.hook('Stop', { prompt_id: 'resume', phase: 'final' })
  r.f.advance(3100); r.status('idle'); await r.sync()
  expect(r.outcomes(row.id)).toEqual(['in_session', 'completed'])
  await r.m.tick()
  expect([writes().length, r.offers.length]).toEqual([1, 1])
  expect(r.m.currentGen()?.resume_sent).toBeUndefined()
})

test('C4 reuses the C5 pending Item line and durable id across client restart', async () => {
  const r = await mainRig()
  r.writer.write = write => r.client.recordItemWrite(write)
  await r.hook('UserPromptSubmit')
  await r.hook('StopFailure', { error: 'overloaded' })
  const { key, create } = r.m.currentGen()!.resume_items[0]
  const restarted = new OnsenClient(r.client.cfg)
  for (let n = 0; n < 10; n++) {
    await r.m.pump()
    restarted.recordItemWrite({ key, item: create })
  }
  const lines = () => readFileSync(r.client.spool, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(lines()).toEqual([{ k: 'item', r: { key, item: create } }])
  await r.sync()
  const [row] = r.f.rows.values()
  expect(restarted.writtenItemId(key)).toBe(row!.id)
  await r.hook('UserPromptSubmit', { prompt_id: 'continued', dids: [] })
  await r.sync()
  expect(lines().map(line => line.k)).toEqual(['item', 'item'])
  expect(lines()[1].r).toMatchObject({ id: row!.id, outcome: 'superseded' })
  expect(row).toMatchObject({ state: 'cancelled', reason: 'superseded' })
  expect(restarted.writtenItemId(key)).toBeUndefined()
  expect(r.f.calls.filter(call => call.body.kind === 'resume')).toHaveLength(1)
})

test('C4 a process cut records the old background count; an item failure and an asked restart create no resume', async () => {
  const d = await mainRig()
  d.status('busy', 2)
  await d.hook('UserPromptSubmit')
  await d.hook('SessionEnd')
  await until(() => d.f.rows.size === 1)
  const row = [...d.f.rows.values()][0]!
  expect(row.payload.text).toContain('（對話結束），接著做沒做完的；沒有要接的就直接結束這一回合。當時有 2 個背景工作在跑，重開後已經不在。')
  expect(row.not_before).toBeNull()

  const other = await mainRig()
  const message = other.f.add('work')
  await other.bind(message)
  await other.hook('StopFailure', { error: 'server_error' }); await other.sync()
  await other.hook('StopFailure', { error: 'server_error' })
  await other.hook('UserPromptSubmit', { prompt_id: 'typing' })
  other.m.markEnd('asked')
  await other.hook('SessionEnd')
  expect(other.outcomes('work')).toContain('error')
  expect([...other.f.rows.keys()]).toEqual(['work'])
})

async function accountCut(onOffer?: () => Promise<boolean>) {
  const r = await mainRig(undefined, onOffer)
  r.setWall({ walled: true, clearedMs: null })
  await r.hook('UserPromptSubmit')
  await r.hook('StopFailure', { error: 'rate_limit' })
  await until(() => !!r.m.currentGen()?.resume_items?.[0]?.id)
  const row = [...r.f.rows.values()][0]!
  r.m.routeResume(itemRef(row), row.payload.text)
  return { ...r, row }
}

test('C4 switch to take imports an unsent pull cut, and waits for a pull stream write already in flight', async () => {
  const pending = await mainRig()
  pending.useLegacyCopy(true)
  await pending.hook('UserPromptSubmit')
  await pending.hook('StopFailure', { error: 'overloaded' })
  const retry = pending.m.currentGen()!.cut_turn.retry_at
  pending.useLegacyCopy(false); await pending.m.pump()
  await until(() => pending.f.rows.size === 1)
  expect([...pending.f.rows.values()][0]!.not_before).toBe(new Date(retry).toISOString())
  expect(pending.m.currentGen()?.cut_turn).toBeUndefined()
  expect(pending.offers).toHaveLength(0)

  let finish!: (sent: boolean) => void
  const writing = await mainRig(0, () => new Promise(resolve => { finish = resolve }))
  writing.useLegacyCopy(true)
  await writing.hook('UserPromptSubmit')
  await writing.hook('StopFailure', { error: 'overloaded' })
  const receipt = writing.m.pump()
  await until(() => writing.offers.length === 1)
  writing.useLegacyCopy(false); await writing.m.pump()
  finish(true); await receipt; await writing.m.pump()
  expect(writing.m.currentGen()!.resumes).toBe(1)
  expect(writing.f.calls.filter(c => c.body.kind === 'resume')).toHaveLength(0)
})

test.each(['queued create', 'waiting row'])('C4 a refused new prompt shares the session’s %s', async stage => {
  const r = await mainRig()
  r.writer.write = write => r.client.recordItemWrite(write)
  r.setWall({ walled: true, clearedMs: null })
  await r.hook('UserPromptSubmit')
  await r.hook('StopFailure', { error: 'rate_limit' })
  if (stage === 'waiting row') await r.sync()
  const key = r.m.currentGen()!.resume_items[0].key
  await r.hook('StopFailure', { prompt_id: 'refused-retry', error: 'rate_limit' })
  await r.sync()
  const rows = [...r.f.rows.values()]
  expect(rows).toHaveLength(1)
  expect(r.f.calls.filter(c => c.body.kind === 'resume').map(c => c.key)).toEqual([key])
  r.m.routeResume(itemRef(rows[0]!), rows[0]!.payload.text)
  r.setWall({ walled: false, clearedMs: Date.now() + 1000 })
  await until(() => { void r.m.pump(); return r.offers.length === 1 })
  await r.hook('UserPromptSubmit', { prompt_id: 'received', dids: [r.offers[0].params.meta.did] })
  await r.hook('Stop', { prompt_id: 'received', phase: 'final' })
  r.f.advance(REGISTRY_SETTLE_MS + 1); r.status('idle'); await r.sync()
  expect(r.outcomes(rows[0]!.id)).toEqual(['in_session', 'completed'])
  expect(r.offers).toHaveLength(1)
  await r.hook('UserPromptSubmit', { prompt_id: 'later-work', dids: [] })
  await r.hook('StopFailure', { prompt_id: 'later-work', error: 'server_error' }); await r.sync()
  expect([...r.f.rows.values()].map(row => row.state)).toEqual(['completed', 'waiting'])
})

test('C4 a refused resume probe belongs to its claimed row even if StopFailure is the first hook', async () => {
  const r = await accountCut()
  r.setWall({ walled: false, clearedMs: Date.now() + 1000 })
  await r.m.pump()
  await r.hook('StopFailure', { prompt_id: 'probe', error: 'rate_limit' })
  await r.sync()
  expect(r.outcomes(r.row.id)).toEqual(['in_session', 'usage_limit_probe'])
  expect(r.f.rows.size).toBe(1)
})

test.each(['settling', 'background'])('C4 a later itemless turn lets the delivered resume finish (%s)', async phase => {
  const background = phase === 'background'
  const r = await accountCut()
  r.setWall({ walled: false, clearedMs: Date.now() + 1000 })
  await r.m.pump()
  await r.hook('UserPromptSubmit', { prompt_id: 'received', dids: [r.offers[0].params.meta.did] })
  await r.hook('Stop', { prompt_id: 'received', phase: 'final' })
  r.f.advance(background ? REGISTRY_SETTLE_MS + 1 : 100)
  r.status('idle', background ? 1 : 0); await r.sync()
  const prior: Outcome[] = background ? ['in_session', 'background'] : ['in_session']
  expect(r.outcomes(r.row.id)).toEqual(prior)
  await r.hook('UserPromptSubmit', { prompt_id: 'notification', dids: [] })
  await r.sync()
  expect(r.outcomes(r.row.id)).toEqual(prior)
  await r.hook('Stop', { prompt_id: 'notification', phase: 'final' })
  r.f.advance(REGISTRY_SETTLE_MS + 1); r.status('idle'); await r.sync()
  expect(r.outcomes(r.row.id)).toEqual([...prior, 'completed'])
  expect(r.offers).toHaveLength(1)
})

test.each(['bound', 'done'])('C4 a folded %s M1 delivery protects a resume without a local claim', async state => {
  const r = await accountCut()
  const receipt = r.m.items(it => it.onsen_items?.[0]?.onsen_item_id === r.row.id)[0]!
  r.journal.write('msg', receipt.id, state, { gen: r.m.currentGen()!.id, prompt_id: 'received' })
  await r.hook('UserPromptSubmit', { prompt_id: 'automatic', dids: [] })
  await r.sync()
  expect(r.row.state).toBe('waiting')
  expect(r.f.calls.some(c => c.body.outcome === 'superseded')).toBe(false)
})

test('C4 an in-session claim protects a resume before the M1 bound write', async () => {
  const r = await accountCut()
  r.setWall({ walled: false, clearedMs: Date.now() + 1000 }); await r.m.pump()
  r.claims.bind(r.row.id, 'main', 'received', r.sid); await r.sync()
  await r.hook('UserPromptSubmit', { prompt_id: 'automatic', dids: [] }); await r.sync()
  expect(r.outcomes(r.row.id)).toEqual(['in_session'])
})

test('C4 a delayed create acknowledgement respects an existing M1 delivery of that Item', async () => {
  const r = await mainRig()
  r.writer.write = write => r.client.recordItemWrite(write)
  r.setWall({ walled: true, clearedMs: null })
  const request = r.client.request.bind(r.client)
  let release!: () => void
  const ack = new Promise<void>(resolve => { release = resolve })
  spyOn(r.client, 'request').mockImplementation(async (...args) => {
    const reply = await request(...args)
    if (args[0] === 'POST' && args[1] === r.mode.path) await ack
    return reply
  })
  await r.hook('UserPromptSubmit')
  await r.hook('StopFailure', { error: 'rate_limit' })
  const writing = r.sync()
  await until(() => r.f.rows.size === 1)
  const row = [...r.f.rows.values()][0]!
  r.m.routeResume(itemRef(row), row.payload.text)
  const receipt = r.m.items(it => it.onsen_items?.[0]?.onsen_item_id === row.id)[0]!
  r.journal.write('msg', receipt.id, 'bound', { gen: r.m.currentGen()!.id, prompt_id: 'received' })
  await r.hook('UserPromptSubmit', { prompt_id: 'notification', dids: [] })
  release()
  await writing; await r.sync()
  expect(r.journal.get('msg', receipt.id)?.state).toBe('bound')
  expect(r.f.calls.some(c => c.body.outcome === 'superseded')).toBe(false)
})

test('C4 an offline unbound resume remembers the continuation and expires as superseded', async () => {
  const r = await accountCut()
  r.setWall({ walled: false, clearedMs: Date.now() + 1000 })
  await r.m.pump()
  r.f.down(true)
  await r.hook('UserPromptSubmit', { prompt_id: 'automatic', dids: [] })
  await r.hook('Stop', { prompt_id: 'automatic', phase: 'final' })
  expect(r.client.hasItemReports()).toBe(false)
  r.f.advance(25_000); r.claims.start()
  await until(() => r.client.hasItemReports())
  await r.sync()
  r.f.down(false); await r.sync()
  expect(r.outcomes(r.row.id)).toEqual(['superseded'])
  expect(r.misses).toEqual([r.row.id])
})

test('C4 a same-prompt independent turn supersedes the waiting row at its latest version', async () => {
  const r = await accountCut()
  expect(r.f.calls.find(c => c.body.kind === 'resume')!.body).not.toHaveProperty('not_before')
  await r.hook('PreToolUse', { sub: true })
  await r.hook('StopFailure', { error: 'rate_limit' })
  expect(r.row.state).toBe('waiting')
  expect(r.f.rows.size).toBe(1)
  r.f.change(r.row, 'updated')
  const version = r.row.version
  await r.hook('UserPromptSubmit', { dids: [] })
  await until(() => r.row.state === 'cancelled')
  expect(r.f.calls.filter(c => c.body.outcome === 'superseded')).toMatchObject([
    { path: '/v1/items/' + r.row.id, body: { expected_version: version, outcome: 'superseded' } },
  ])
  await r.hook('Stop', { phase: 'final' })
  await r.m.tick()
  expect(r.row.reason).toBe('superseded')
  expect(r.offers).toEqual([])
})

test.each(['UserPromptSubmit', 'PreToolUse', 'Stop'])('C4 a background notification first seen at %s preserves the waiting resume', async event => {
  const r = await accountCut()
  await r.hook(event, { prompt_id: 'notification', source: 'task-notification', dids: [], phase: 'final' })
  if (event !== 'Stop') await r.hook('Stop', { prompt_id: 'notification', phase: 'final' })
  await r.sync()
  expect(r.row.state).toBe('waiting')
  expect(r.f.calls.filter(c => c.body.outcome)).toHaveLength(0)
})

test('a pull member keeps its local offer binding when a background notification opens a turn', async () => {
  const r = await mainRig()
  r.useLegacyCopy(true)
  const did = r.enqueue(r.f.add('legacy-delivery'), true)
  await until(() => r.journal.get('msg', did)?.state === 'offered')
  await r.hook('UserPromptSubmit', { prompt_id: 'legacy-prompt', source: 'task-notification', dids: [] })
  expect(r.journal.get('msg', did)).toMatchObject({ state: 'bound', prompt_id: 'legacy-prompt' })
  expect(r.f.calls.some(c => c.path.endsWith('/take'))).toBe(false)
})

test('a take member ignores a delivery id quoted inside background output', async () => {
  const r = await accountCut()
  const did = r.enqueue(r.f.add('quoted-work', 'call'))
  await r.hook('UserPromptSubmit', { prompt_id: 'notification', source: 'task-notification', dids: [did], channel_dids: [] })
  await r.hook('Stop', { prompt_id: 'notification', phase: 'final' }); await r.sync()
  expect(r.journal.get('msg', did)?.state).toBe('queued')
  expect(r.row.state).toBe('waiting')
})

test('C4 a new prompt first seen at a tool with no origin cannot discard the interrupted prompt', async () => {
  const r = await accountCut()
  await r.hook('PreToolUse', { prompt_id: 'unidentified', tool_name: 'Read' })
  await r.hook('Stop', { prompt_id: 'unidentified', phase: 'final' }); await r.sync()
  expect(r.row.state).toBe('waiting')
})

test('C4 auto-resume between the server take and its response spools superseded without a stream write', async () => {
  const r = await accountCut()
  r.f.delayTake(100)
  r.setWall({ walled: false, clearedMs: Date.now() + 1000 })
  const offer = r.m.pump()
  await until(() => r.row.state === 'claimed')
  const claim = r.row.claim!.id
  await r.hook('PreToolUse', { prompt_id: 'turn', tool_name: 'Read' })
  await offer
  await r.sync()
  expect(r.f.history).toMatchObject([{ item_id: r.row.id, body: { claim_id: claim, outcome: 'superseded' } }])
  expect(r.row).toMatchObject({ state: 'cancelled', reason: 'superseded', failures: 0 })
  expect(r.f.calls.some(c => c.body.expected_version !== undefined)).toBe(false)
  expect(r.offers).toEqual([])
})

test('C4 a take recovered by its idempotency key reports the intervening auto-resume', async () => {
  const r = await accountCut()
  const request = r.mode.req
  let lost = false
  spyOn(r.mode, 'req').mockImplementation(async (...args) => {
    const reply = await request(...args)
    if (!lost && args[1].endsWith('/take')) {
      lost = true
      await r.hook('PreToolUse', { prompt_id: 'turn', tool_name: 'Read' })
      throw Error('take response lost')
    }
    return reply
  })
  r.setWall({ walled: false, clearedMs: Date.now() + 1000 })
  await r.m.pump(); await r.sync()
  const takes = r.f.calls.filter(c => c.path.endsWith('/take'))
  expect(takes).toHaveLength(2)
  expect(takes[0]!.key).toBe(takes[1]!.key)
  expect(r.outcomes(r.row.id)).toEqual(['superseded'])
  expect(r.offers).toEqual([])
})

test.each(['PreToolUse', 'Stop'])('C4 the first %s binds the offered resume claim when UserPromptSubmit was lost', async first => {
  const r = await accountCut()
  r.setWall({ walled: false, clearedMs: Date.now() + 1000 }); await r.m.pump()
  const did = r.offers[0].params.meta.did
  expect(r.claims.owns(r.row.id)).toBe(true)
  await r.hook(first, { prompt_id: 'by-claim', tool_name: 'Read', phase: 'final' })
  await r.sync()
  expect(r.outcomes(r.row.id)).toEqual(['in_session'])
  expect(r.journal.get('msg', did)?.prompt_id).toBe('by-claim')
  if (first !== 'Stop') await r.hook('Stop', { prompt_id: 'by-claim', phase: 'final' })
  r.f.advance(REGISTRY_SETTLE_MS + 1); r.status('idle'); await r.sync()
  expect(r.outcomes(r.row.id)).toEqual(['in_session', 'completed'])
})

test('C4 a late did whose re-take is blocked preserves the unrelated waiting resume', async () => {
  const r = await accountCut()
  r.client.stop()
  r.writer.write = write => r.client.recordItemWrite(write)
  const prior = r.f.add('prior-claim')
  await r.receiver.receive([itemRef(prior)])
  r.claims.report(prior.id, 'cut')
  const late = r.f.add('late-work', 'call'), did = r.enqueue(late)
  expect(r.claims.blocked()).toBe(true)
  await r.hook('UserPromptSubmit', { prompt_id: 'late', dids: [did] })
  await r.sync(); await r.m.pump(); await r.sync()
  expect(r.journal.get('msg', did)?.state).toBe('queued')
  expect(r.outcomes(late.id)).toEqual([])
  expect(r.row.state).toBe('waiting')
  expect(r.f.calls.some(c => c.body.outcome === 'superseded')).toBe(false)
})

test.each(['item id', 'earlier did'])('C4 a prompt naming the %s binds the current receipt for that Item', async name => {
  const r = await accountCut()
  const row = r.f.add('named-work', 'call')
  const old = r.enqueue(row)
  r.journal.write('msg', old, 'done', { reason: 'old receipt' })
  const current = r.enqueue(row)
  await r.hook('UserPromptSubmit', { prompt_id: 'named', dids: [name === 'item id' ? row.id : old] })
  await r.sync()
  expect(r.outcomes(row.id)).toEqual(['in_session'])
  expect(r.journal.get('msg', current)).toMatchObject({ state: 'bound', prompt_id: 'named' })
  expect(r.row.state).toBe('waiting')
})

test('C4 a claimed offer that never reaches a turn is superseded', async () => {
  const claimed = await accountCut()
  claimed.setWall({ walled: false, clearedMs: Date.now() + 1000 })
  await claimed.m.pump()
  expect(claimed.offers).toHaveLength(1)
  await claimed.hook('UserPromptSubmit', { prompt_id: 'automatic', dids: [] })
  await claimed.hook('Stop', { prompt_id: 'automatic', phase: 'final' })
  expect(claimed.client.hasItemReports()).toBe(false)
  claimed.f.advance(20_001); claimed.claims.start()
  await until(() => claimed.client.hasItemReports())
  await claimed.sync(); await claimed.m.tick()
  expect(claimed.outcomes(claimed.row.id)).toEqual(['superseded'])
  expect(claimed.offers).toHaveLength(1)
})

test.each(['same prompt', 'next prompt'])('settled 59: a queued resume actually enters the %s after an independent turn starts', async timing => {
  const r = await accountCut()
  r.setWall({ walled: false, clearedMs: Date.now() + 1000 })
  await r.m.pump()
  const did = r.offers[0].params.meta.did, claim = r.row.claim!.id
  await r.hook('UserPromptSubmit', { prompt_id: 'automatic', dids: [] })
  if (timing === 'next prompt') await r.hook('Stop', { prompt_id: 'automatic', phase: 'final' })
  await r.sync()
  expect(r.row.state).toBe('claimed')
  const prompt_id = timing === 'next prompt' ? 'with-text' : 'automatic'
  await r.hook('UserPromptSubmit', { prompt_id, dids: [did] })
  await r.hook('Stop', { prompt_id, phase: 'final' })
  r.f.advance(REGISTRY_SETTLE_MS + 1); r.status('idle'); await r.sync()
  expect(r.outcomes(r.row.id)).toEqual(['in_session', 'completed'])
  expect(r.f.history.every(h => h.body.claim_id === claim)).toBe(true)
  expect(r.offers).toHaveLength(1)
})

test.each([true, false])('settled 59: continuation during the stream write reports what reached the turn (write=%p)', async written => {
  let finish!: (ok: boolean) => void
  const r = await accountCut(() => new Promise(resolve => { finish = resolve }))
  r.setWall({ walled: false, clearedMs: Date.now() + 1000 })
  const sending = r.m.pump()
  await until(() => r.offers.length === 1)
  await r.hook('UserPromptSubmit', { prompt_id: 'automatic', dids: [] })
  await r.sync()
  expect(r.outcomes(r.row.id)).toEqual([])
  finish(written); await sending
  if (written) {
    await r.hook('UserPromptSubmit', { prompt_id: 'with-text', dids: [r.offers[0].params.meta.did] })
    await r.hook('Stop', { prompt_id: 'with-text', phase: 'final' })
    r.f.advance(REGISTRY_SETTLE_MS + 1); r.status('idle')
  }
  await r.sync()
  expect(r.outcomes(r.row.id)).toEqual(written ? ['in_session', 'completed'] : ['superseded'])
})

test.each(['late receipt', 'session end', 'confirmed idle'])('settled 59: a long independent turn leaves the queued input open for its %s', async end => {
  const r = await accountCut()
  r.setWall({ walled: false, clearedMs: Date.now() + 1000 }); await r.m.pump()
  const did = r.offers[0].params.meta.did
  await r.hook('UserPromptSubmit', { prompt_id: 'automatic', dids: [] })
  r.f.advance(20_001); r.claims.start()
  await until(() => r.client.hasItemReports()); await r.sync()
  expect(r.row.state).toBe('waiting')
  expect(r.outcomes(r.row.id)).toEqual(['not_taken'])
  if (end === 'late receipt') {
    await r.hook('Stop', { prompt_id: 'automatic', phase: 'final' })
    r.m.statusIdle(true)
    await r.hook('UserPromptSubmit', { prompt_id: 'queued-text', dids: [did] })
    await r.hook('Stop', { prompt_id: 'queued-text', phase: 'final' })
    r.f.advance(REGISTRY_SETTLE_MS + 1); r.status('idle'); await r.sync()
    expect(r.outcomes(r.row.id)).toEqual(['not_taken', 'in_session', 'completed'])
    expect(r.row.state).toBe('completed')
  } else {
    if (end === 'confirmed idle') {
      await r.hook('Stop', { prompt_id: 'automatic', phase: 'final' })
      const now = Date.now()
      r.m.statusIdle(true, now); await r.sync()
      expect(r.row.state).toBe('waiting')
      r.m.statusIdle(true, now + MAIN_IDLE_CONFIRM_MS + 1)
    } else await r.hook('SessionEnd')
    await r.sync()
    expect(r.row).toMatchObject({ state: 'cancelled', reason: 'superseded' })
  }
  expect(r.offers).toHaveLength(1)
})

test.each(['waiting', 'claimed before the receipt', 'claimed after the receipt'])('settled 59: after a blocked claim spool the late receipt completes an Item that is %s', async state => {
  const r = await accountCut()
  r.client.stop()
  r.writer.write = write => r.client.recordItemWrite(write)
  r.setWall({ walled: false, clearedMs: Date.now() + 1000 }); await r.m.pump()
  const did = r.offers[0].params.meta.did
  await r.hook('UserPromptSubmit', { prompt_id: 'automatic', dids: [] })
  r.f.advance(20_001); r.claims.start(); await until(() => r.claims.blocked())
  await r.hook('Stop', { prompt_id: 'automatic', phase: 'final' })
  const receiveAndStop = async () => {
    await r.hook('UserPromptSubmit', { prompt_id: 'received-late', dids: [did] })
    await r.hook('Stop', { prompt_id: 'received-late', phase: 'final' })
  }
  if (state !== 'claimed before the receipt') await receiveAndStop()
  await r.sync()
  if (state !== 'waiting') {
    const held = await r.mode.req('POST', r.mode.path + '/take', { connector: r.mode.connector, item_ids: [r.row.id], wait: 0, limit: 1 },
      3000, { 'Idempotency-Key': crypto.randomUUID() })
    expect(held?.json.data.items).toHaveLength(1)
    if (state === 'claimed before the receipt') await receiveAndStop()
    await r.m.pump()
    const takes = () => r.f.calls.filter(c => c.path.endsWith('/take')).length
    const before = takes()
    await r.m.pump()
    expect(takes()).toBe(before)
    const released = await fetch(r.f.base + '/v1/items/' + r.row.id + '/report', { method: 'PUT',
      headers: { Authorization: 'Bearer test-member', 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ claim_id: held!.json.data.claim_id, outcome: 'not_taken', at: new Date(r.f.now()).toISOString() }) })
    expect(await released.json()).toMatchObject({ data: { state: 'waiting' } })
  }
  r.m.initMain(); r.m.routeResume(itemRef(r.row), r.row.payload.text)
  await until(() => r.claims.inSession(r.row.id)); await r.sync()
  r.f.advance(REGISTRY_SETTLE_MS + 1); r.status('idle'); await r.sync()
  const expected: Outcome[] = ['not_taken', 'in_session', 'completed']
  if (state !== 'waiting') expected.unshift('not_taken')
  expect(r.outcomes(r.row.id)).toEqual(expected)
  expect(r.offers).toHaveLength(1)
})

async function waitingModelCut() {
  const r = await mainRig()
  await r.hook('UserPromptSubmit')
  await r.hook('StopFailure', { error: 'overloaded' })
  await until(() => !!r.m.currentGen()?.resume_items?.[0]?.id)
  const resume = [...r.f.rows.values()][0]!
  return { ...r, resume, line: resume.payload.text as string }
}

test('settled 59: the next delivery carries the waiting line once and its normal Stop withdraws that exact resume', async () => {
  const r = await waitingModelCut()
  const { key } = r.m.currentGen()!.resume_items[0]
  await r.bind(r.f.add('message'))
  const content = r.offers[0].params.content
  expect(content).toContain('message')
  expect(content.split(r.line)).toHaveLength(2)
  expect(r.resume.state).toBe('waiting')
  expect(r.f.calls.some(c => c.path.endsWith('/take') && c.body.item_ids?.includes(r.resume.id))).toBe(false)
  await r.hook('Stop', { phase: 'check' }); await r.sync()
  expect(r.resume.state).toBe('waiting')
  expect(r.client.writtenItemId(key)).toBe(r.resume.id)
  await r.hook('Stop', { phase: 'final' }); await r.sync()
  expect(r.resume).toMatchObject({ state: 'cancelled', reason: 'withdrawn' })
  expect(r.client.writtenItemId(key)).toBeUndefined()
  expect(r.f.calls.filter(c => c.path === '/v1/items/' + r.resume.id && c.body.outcome)).toMatchObject([{ body: { expected_version: 1, outcome: 'withdrawn' } }])
})

test.each([false, true])('settled 59: a turn first seen at a tool withdraws its carrier only with a matching receipt (late did=%p)', async received => {
  const r = await waitingModelCut()
  const did = r.enqueue(r.f.add('carrier'))
  await until(() => r.journal.get('msg', did)?.state === 'offered')
  expect(r.offers[0].params.content).toContain(r.line)
  await r.hook('PreToolUse', { prompt_id: 'tool-first', tool_name: 'Read' })
  if (received) await r.hook('UserPromptSubmit', { prompt_id: 'tool-first', dids: [did] })
  await r.hook('Stop', { prompt_id: 'tool-first', phase: 'final' }); await r.sync()
  expect(r.resume.state).toBe(received ? 'cancelled' : 'waiting')
  expect(r.resume.reason).toBe(received ? 'withdrawn' : null)
})

test('settled 59: when the wall clears with a message already waiting, the resume rides that message', async () => {
  const r = await accountCut()
  r.enqueue(r.f.add('also-waiting'))
  r.setWall({ walled: false, clearedMs: Date.now() + 1000 })
  await until(() => { void r.m.pump(); return r.offers.length === 1 })
  expect(r.offers).toHaveLength(1)
  expect(r.offers[0].params.content).toContain('also-waiting')
  expect(r.offers[0].params.content.split(r.row.payload.text)).toHaveLength(2)
  expect(r.row.state).toBe('waiting')
  await r.hook('UserPromptSubmit', { dids: [r.offers[0].params.meta.did] })
  await r.hook('Stop', { phase: 'final' }); await r.sync()
  expect(r.row.reason).toBe('withdrawn')
})

test.each(['PostToolUse', 'Stop'])('settled 59: a row pulled at %s carries the line into that prompt once', async boundary => {
  const r = await waitingModelCut()
  const turn = { prompt_id: 'background', source: 'task-notification' }
  await r.hook('UserPromptSubmit', turn)
  r.enqueue(r.f.add('during-task'))
  const got = await r.hook(boundary, { ...turn, phase: 'check' })
  expect((got.additionalContext ?? got.block)!.split(r.line)).toHaveLength(2)
  r.enqueue(r.f.add('also-during-task')); await r.sync()
  // If the resume lookup is still running, syncNow only requests another pass.
  // The next pull needs the first row's in_session report to clear.
  await until(() => !r.claims.blocked())
  expect(r.outcomes('during-task')).toEqual(['in_session'])
  const more = await r.hook('PostToolUse', turn)
  expect(more.additionalContext).toContain('also-during-task')
  expect(more.additionalContext).not.toContain(r.line)
  await r.hook('Stop', { ...turn, phase: 'final' }); await r.sync()
  await until(() => r.resume.state === 'cancelled')
  expect(r.resume.reason).toBe('withdrawn')
})

test('a background hook leaves the next row queued until the first in_session report clears', async () => {
  const r = await mainRig()
  const turn = { prompt_id: 'background', source: 'task-notification' }
  await r.hook('UserPromptSubmit', turn)
  r.enqueue(r.f.add('first-row'))
  expect((await r.hook('PostToolUse', turn)).additionalContext).toContain('first-row')
  // This rig has no resume writer running, so we control when the report goes out.
  expect(r.claims.blocked()).toBe(true)
  const next = r.f.add('next-row'), did = r.enqueue(next)
  expect((await r.hook('PostToolUse', turn)).additionalContext).toBeUndefined()
  expect(r.journal.get('msg', did)?.state).toBe('queued')
  expect(next.state).toBe('waiting')
  await r.sync()
  expect((await r.hook('PostToolUse', turn)).additionalContext).toContain(next.id)
  expect(r.journal.get('msg', did)).toMatchObject({ state: 'bound', prompt_id: turn.prompt_id, via_pull: true })
  await r.sync()
  expect((await r.hook('Stop', { ...turn, phase: 'check' })).block).toBeUndefined()
  await r.hook('Stop', { ...turn, phase: 'final' })
  r.f.advance(REGISTRY_SETTLE_MS + 1); r.status('idle'); await r.sync()
  expect(r.offers).toHaveLength(0)
  expect(r.f.calls.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes(next.id))).toHaveLength(1)
  expect(r.outcomes(next.id)).toEqual(['in_session', 'completed'])
})

test('settled 59: a failed carrier and an unrelated normal Stop keep the line for the next delivery', async () => {
  const r = await waitingModelCut()
  await r.bind(r.f.add('first-carrier'))
  expect(r.offers[0].params.content).toContain(r.line)
  await r.hook('StopFailure', { error: 'server_error' }); await r.sync()
  await r.hook('UserPromptSubmit', { prompt_id: 'background', source: 'task-notification', dids: [] })
  await r.hook('Stop', { prompt_id: 'background', phase: 'final' }); await r.sync()
  expect(r.resume.state).toBe('waiting')
  await r.bind(r.f.add('second-carrier'))
  expect(r.offers.at(-1).params.content).toContain(r.line)
  await r.hook('Stop', { phase: 'final' }); await r.sync()
  expect(r.resume.reason).toBe('withdrawn')
})

test('settled 59: an older acknowledged resume recovers its sentence from its original journal entry', async () => {
  const r = await waitingModelCut()
  const g = r.m.currentGen()!, { key, id, session } = g.resume_items[0]
  r.journal.write('main', g.id, g.state, { resume_items: [{ key, id, session }] })
  r.m.initMain()
  await r.bind(r.f.add('after-restart'))
  expect(r.offers[0].params.content).toContain(r.line)
  await r.hook('Stop', { phase: 'final' }); await r.sync()
  expect(r.resume.reason).toBe('withdrawn')
})

test('settled 59: a new session receives its row without the previous session’s resume', async () => {
  const r = await waitingModelCut(), session_id = crypto.randomUUID()
  await r.hook('SessionStart', { session_id, source: 'clear' })
  const did = r.enqueue(r.f.add('another-session'))
  await until(() => r.offers.length === 1)
  expect(r.offers[0].params.content).not.toContain(r.line)
  await r.hook('UserPromptSubmit', { session_id, prompt_id: 'new', dids: [did] })
  await r.hook('Stop', { session_id, prompt_id: 'new', phase: 'final' }); await r.sync()
  expect(r.resume.state).toBe('waiting')
})

test('settled 59: a carrier can finish before the create is acknowledged', async () => {
  const r = await mainRig()
  r.writer.write = write => r.client.recordItemWrite(write)
  await r.hook('UserPromptSubmit')
  await r.hook('StopFailure', { error: 'overloaded' })
  const line = r.m.currentGen()!.resume_items[0].create.body.text
  const did = r.enqueue(r.f.add('early-carrier'))
  await until(() => r.offers.length === 1)
  expect(r.offers[0].params.content).toContain(line)
  await r.hook('UserPromptSubmit', { prompt_id: 'early', dids: [did] })
  await r.hook('Stop', { prompt_id: 'early', phase: 'final' })
  expect(r.f.rows.size).toBe(1)
  await r.sync(); await r.m.pump(); await r.sync()
  expect([...r.f.rows.values()].find(row => row.kind === 'resume')).toMatchObject({ state: 'cancelled', reason: 'withdrawn' })
})

test('C4 a resume create acknowledged during an unrelated take preserves the delivery claim', async () => {
  const r = await mainRig()
  const write = r.client.request.bind(r.client), request = r.mode.req
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  spyOn(r.client, 'request').mockImplementation(async (...args) => {
    const reply = await write(...args)
    if (args[0] === 'POST' && args[1] === r.mode.path) await gate
    return reply
  })
  spyOn(r.mode, 'req').mockImplementation(async (...args) => {
    const reply = await request(...args)
    if (args[1].endsWith('/take')) {
      release()
      await until(() => r.m.currentGen()?.resume_items?.some((e: any) => !!e.id))
    }
    return reply
  })
  await r.hook('UserPromptSubmit')
  await r.hook('StopFailure', { error: 'overloaded' })
  await until(() => r.f.rows.size === 1)
  const row = r.f.add('unrelated-message'), did = r.enqueue(row)
  await until(() => r.offers.length > 0 || r.client.hasItemReports() || r.outcomes(row.id).includes('not_taken'))
  await r.sync()
  expect(r.outcomes(row.id)).not.toContain('not_taken')
  expect(r.journal.get('msg', did)?.state).toBe('offered')
  expect(r.offers).toHaveLength(1)
})

test.each([400, 403, 409])('C4 a permanent HTTP %i rejects one spooled create and leaves other resumes deliverable', async status => {
  const r = await mainRig()
  const request = r.client.request.bind(r.client)
  let calls = 0, release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  spyOn(r.client, 'request').mockImplementation(async (...args) => {
    if (args[0] !== 'POST' || args[1] !== r.mode.path) return request(...args)
    calls++
    await gate
    return { status, json: { error: { code: 'invalid_request' } } }
  })
  await r.hook('UserPromptSubmit')
  await r.hook('StopFailure', { error: 'overloaded' })
  await until(() => calls === 1)
  const other = r.f.add('previous-resume', 'resume', { from: 'adam', payload: { text: '之前的工作' } })
  r.m.routeResume(itemRef(other), other.payload.text)
  await until(() => r.offers.length === 1)
  release()
  await until(() => r.client.skipped.count === 1)
  for (let i = 0; i < 10; i++) { await r.m.pump(); await r.sync() }
  expect(calls).toBe(1)
  expect(r.logs.filter(l => l.includes('moved to rejected.jsonl'))).toHaveLength(1)
  expect(r.m.currentGen()?.resume_items?.some((e: any) => e.create)).toBe(false)
  expect(r.client.pendingBytes()).toBe(0)
  expect(JSON.parse(readFileSync(r.client.rejected, 'utf8').trim()).line.k).toBe('item')
})

test('C4 a permanently refused DELETE retires its local offer and advances the spool once', async () => {
  const r = await accountCut()
  r.client.stop()
  r.writer.write = write => r.client.recordItemWrite(write)
  const request = r.client.request.bind(r.client)
  let deletes = 0
  spyOn(r.client, 'request').mockImplementation(async (...args) => {
    if (args[0] !== 'DELETE') return request(...args)
    deletes++
    return { status: 409, json: { error: { code: 'version_conflict' } } }
  })
  await r.hook('UserPromptSubmit', { prompt_id: 'automatic', dids: [] })
  // A spool pass already in flight makes syncNow return at once; wait for the DELETE's own pass before counting.
  await until(() => { void r.sync(); return deletes > 0 && r.client.pendingBytes() === 0 })
  for (let i = 0; i < 10; i++) { await r.m.pump(); await r.sync() }
  r.m.routeResume(itemRef(r.row), r.row.payload.text)
  expect([deletes, r.client.skipped.count, r.client.pendingBytes(), r.offers.length]).toEqual([1, 1, 0, 0])
  expect(r.logs.filter(l => l.includes('moved to rejected.jsonl'))).toHaveLength(1)
})

test.each(['accepted', 'rejected'])('C4 an identical sentence keeps its own Item id while another create is %s', async outcome => {
  const r = await mainRig()
  r.writer.write = write => r.client.recordItemWrite(write)
  r.setWall({ walled: true, clearedMs: null })
  await r.hook('UserPromptSubmit')
  await r.hook('StopFailure', { error: 'rate_limit' })
  const text = r.m.currentGen()!.resume_items[0].create.body.text
  const other = r.f.add('same-sentence', 'resume', { from: 'adam', payload: { text } })
  r.m.routeResume(itemRef(other), text)
  if (outcome === 'rejected') {
    const request = r.client.request.bind(r.client)
    spyOn(r.client, 'request').mockImplementation((...args) => args[0] === 'POST' && args[1] === r.mode.path
      ? Promise.resolve({ status: 400, json: { error: 'invalid_request' } }) : request(...args))
  }
  await r.sync()
  await r.hook('UserPromptSubmit', { prompt_id: 'independent', dids: [] })
  await r.sync()
  const count = outcome === 'accepted' ? 2 : 1
  expect([...r.f.rows.values()].map(row => row.reason)).toEqual(Array(count).fill('superseded'))
  expect(r.f.calls.filter(c => c.body.outcome === 'superseded')).toHaveLength(count)
  expect(r.offers).toHaveLength(0)
})

test('C4 a waiting peek before the create acknowledgement shares the same supersede write', async () => {
  const r = await mainRig()
  r.setWall({ walled: true, clearedMs: null })
  const request = r.client.request.bind(r.client)
  let release!: () => void
  const ack = new Promise<void>(resolve => { release = resolve })
  const requests = spyOn(r.client, 'request').mockImplementation(async (...args) => {
    const reply = await request(...args)
    if (args[0] === 'POST' && args[1] === r.mode.path) await ack
    return reply
  })
  await r.hook('UserPromptSubmit')
  await r.hook('StopFailure', { error: 'rate_limit' })
  await until(() => r.f.rows.size === 1)
  const row = [...r.f.rows.values()][0]!
  r.m.routeResume(itemRef(row), row.payload.text)
  await r.hook('UserPromptSubmit', { prompt_id: 'independent', dids: [] })
  release()
  await until(() => row.state === 'cancelled')
  await r.sync()
  expect(requests.mock.calls.filter(([method, path]) => method === 'GET' && path === '/v1/items/' + row.id)).toHaveLength(1)
  expect(r.f.calls.filter(c => c.body.outcome === 'superseded')).toHaveLength(1)
  expect(r.offers).toHaveLength(0)
})

test('C4 a lost POST response and a lost DELETE race keep the decision across retries', async () => {
  const r = await mainRig()
  r.writer.write = write => r.client.recordItemWrite(write)
  const request = r.client.request.bind(r.client)
  let losePost = true, conflict = true
  spyOn(r.client, 'request').mockImplementation(async (...args) => {
    const [method, path] = args
    if (method === 'DELETE' && conflict) {
      conflict = false
      r.f.change([...r.f.rows.values()][0]!, 'updated')
    }
    const reply = await request(...args)
    if (method === 'POST' && path === r.mode.path && losePost) { losePost = false; throw Error('POST response lost') }
    return reply
  })
  await r.hook('UserPromptSubmit')
  await r.hook('StopFailure', { error: 'rate_limit' })
  await r.sync()
  expect(r.logs.some(l => l.includes('POST response lost'))).toBe(true)
  await r.hook('UserPromptSubmit', { prompt_id: 'automatic', dids: [] })
  await r.sync() // replay the create, then encounter a newer version on the queued DELETE
  const row = [...r.f.rows.values()][0]!
  expect(row.state).toBe('waiting')
  await r.sync()
  expect(row.state).toBe('cancelled')
  const posts = r.f.calls.filter(c => c.body.kind === 'resume')
  expect(posts).toHaveLength(2)
  expect(posts[0]!.key).toBe(posts[1]!.key)
  expect(r.f.calls.filter(c => c.body.outcome === 'superseded').map(c => c.body.expected_version)).toEqual([1, 2])
  expect(r.f.rows.size).toBe(1)
  expect(r.offers).toEqual([])
})

test.each(['pre-C6', 'C6'])('%s main claim replays as main and only its local UUID can finish the turn', async version => {
  const r = rig(), row = r.f.add('old', 'message', { session_id: 'main' }), sid = crypto.randomUUID()
  await r.mode.probe()
  await r.receiver.receive([itemRef(row)])
  const saved = JSON.parse(readFileSync(r.file, 'utf8'))
  const oldSession = version === 'C6' ? sid : 'main'
  Object.assign(saved.claims.old, { registry_session: version === 'C6' ? undefined : sid, session_id: oldSession, turn: 'turn' })
  writeFileSync(r.file, JSON.stringify(saved))
  const claims = new Claims(r.file, r.client, () => {}, () => {}, r.f.now)
  r.client.recordItemReport({ item_id: row.id, body: { claim_id: row.claim!.id, outcome: 'in_session', session_id: oldSession, at: new Date().toISOString() } })
  r.client.watchItemReports(l => claims.replay(l), (...args) => claims.acknowledged(...args))
  await r.sync()
  expect(row.session_id).toBe('main')
  expect(row.claim!.session_id).toBe('main')
  claims.finalStop('main', 'turn')
  claims.statusRecord(sid, 'idle', () => 0, 0)
  claims.finalStop(sid, 'turn')
  claims.statusRecord('main', 'idle', () => 0, 0)
  expect(r.client.hasItemReports()).toBe(false)
  claims.statusRecord(sid, 'idle', () => 0, 0)
  await r.sync()
  expect(r.outcomes('old')).toEqual(['in_session', 'completed'])
  expect(r.f.history.map(h => h.body.session_id)).toEqual(['main', 'main'])
})

test('an intake spooled just before a crash restores its local turn without sending the binding to Onsen', async () => {
  const r = rig(), row = r.f.add('crash'), sid = crypto.randomUUID()
  await r.mode.probe(); await r.receiver.receive([itemRef(row)])
  const beforeBind = readFileSync(r.file)
  r.receiver.bind([itemRef(row)], 'main', 'receiving-turn', sid)
  writeFileSync(r.file, beforeBind)
  const recovered = new Claims(r.file, r.client, () => {}, () => {}, r.f.now)
  r.client.watchItemReports(l => recovered.replay(l), (...args) => recovered.acknowledged(...args))
  await r.sync()
  // A second restart has only the ledger. The acknowledged intake has left the spool.
  const restored = new Claims(r.file, r.client, () => {}, () => {}, r.f.now)
  r.client.watchItemReports(l => restored.replay(l), (...args) => restored.acknowledged(...args))
  restored.finalStop(sid, 'receiving-turn')
  restored.statusRecord(sid, 'idle', () => 0, 0)
  await r.sync()
  expect(r.outcomes(row.id)).toEqual(['in_session', 'completed'])
  expect(r.f.history.map(h => h.body.session_id)).toEqual(['main', 'main'])
  expect(JSON.stringify(r.f.history)).not.toContain(sid)
})

test.each([false, true])('a C6 report drains without a claim watcher, roamer=%s', async roamer => {
  const r = rig(), row = r.f.add('old-spool'), sid = crypto.randomUUID()
  await r.mode.probe(); await r.receiver.receive([itemRef(row)])
  const client = new OnsenClient({ ...r.client.cfg, roamer })
  client.recordItemReport({ item_id: row.id, body: { claim_id: row.claim!.id, at: new Date().toISOString(), outcome: 'in_session', session_id: sid } })
  await client.syncNow(true)
  expect(row.claim!.session_id).toBe(roamer ? roamerSessionId('adam', sid) : 'main')
  expect(row.in_session_at).toBeTruthy()
})

test('the four roamer bot names resolve to their registered members without lanes', () => {
  for (const [bot, member] of [['space_roamers', 'space-roamers'], ['time_travelers', 'time-travelers'],
    ['@SpaceX_Roamer_bot', 'spacex-roamer'], ['@SpaceY_Roamer_bot', 'spacey-roamer']]) {
    expect(roamerMember({ ROAMER_MODE: '1', ROAMER_BOT_NAME: bot })).toBe(member)
  }
})

test('switch, prerequisites, stable machine/member and all probe refusals', async () => {
  const r = rig()
  expect(switchOn(undefined, 'adam')).toBe(false)
  expect(r.f.calls).toHaveLength(0)
  const valid = { inbox: false, roamer: false, lanes: true, record: true, observation: true }
  for (const key of Object.keys(valid) as Array<keyof typeof valid>) expect(takeRefusal({ ...valid, [key]: !valid[key] })).toBeTruthy()
  expect(takeRefusal(valid)).toBeUndefined()
  expect(machineName('  --Mac_Mini  ')).toBe('mac-mini')
  const { path, connector, req } = r.mode
  for (const status of [400, 404, 409]) { r.f.mode(status); expect(await deliveryMode(req, path, connector)).toMatchObject({ take: false, status }) }
  expect((await deliveryMode(async () => { throw Error('offline') }, path, connector)).take).toBe(false)
  r.f.mode(200); await r.mode.probe()
  expect(r.mode.active).toBe(true)
  expect(r.f.calls.every(c => c.query.get('connector') === 'mac-mini/adam' && c.query.get('limit') === '1')).toBe(true)
})

test('an offline probe retries quickly while a missing credential waits for configuration', async () => {
  const delays: number[] = [], warnings: string[] = []
  let credential = false
  const mode = new TakeMode('adam', async () => {
    if (!credential) return null
    throw new Error('connection refused')
  }, () => {}, (msg, level) => { if (level === 'warn') warnings.push(msg) }, 'local',
  (fn, ms) => { delays.push(ms); return setTimeout(fn, ms) })
  clean.push(() => mode.stop())
  await mode.probe()
  expect(mode.canReceive).toBe(false)
  credential = true
  await mode.probe()
  await mode.probe()
  expect(mode.canReceive).toBe(false)
  expect(delays).toEqual([60_000, 2000])
  expect(warnings).toEqual([expect.stringContaining('no credential'), expect.stringContaining('no response')])
})

for (const envelope of ['detail', 'error']) test('old pull pauses once and resumes for 409 ' + envelope + '.code', async () => {
  const r = rig(), inbox = new OnsenInbox({ file: join(r.dir, 'inbox.json') })
  const pull = new OnsenPuller({ inbox, base: r.f.base, host: 'mac-mini',
    req: async (...args) => {
      const response = await r.client.request(...args)
      if (envelope === 'error' && response?.status === 409) return { status: 409, json: { error: response.json.detail } }
      return response
    }, deliver: async () => 'delivered', log: (_lv, m) => r.logs.push(m) })
  pull.start()
  try {
    await until(() => r.logs.some(s => s.includes('member is on take')))
    expect(pull.health()).toMatchObject({ errors: 0, backoff_s: 0, last_error: null })
  } finally { await pull.stop() }
  await pull.once()
  expect(r.logs.filter(s => s.includes('member is on take'))).toHaveLength(1)
  expect(inbox.based).toBe(false)
  r.f.mode(409); await pull.once()
  expect(inbox.based).toBe(true)
  expect(r.logs.filter(s => s.includes('on pull again'))).toHaveLength(1)
  r.f.mode(200); await pull.once()
  expect(r.logs.filter(s => s.includes('member is on take'))).toHaveLength(2)
})

test('other 409s from old pull still back off as errors', async () => {
  const r = rig(), inbox = new OnsenInbox({ file: join(r.dir, 'inbox.json') })
  const pull = new OnsenPuller({ inbox, base: r.f.base, host: 'mac-mini', req: async () => ({ status: 409, json: { detail: { code: 'conflict' } } }),
    deliver: async () => 'delivered', log: (_lv, m) => r.logs.push(m) })
  pull.start()
  try {
    await until(() => pull.stats.errors > 0)
    expect(pull.health()).toMatchObject({ errors: 1, backoff_s: 2 })
    expect(r.logs.some(s => s.includes('member is on take'))).toBe(false)
  } finally { await pull.stop() }
})

test('resuming the connector keeps a held Call’s scheduled retry', async () => {
  const r = rig(), id = '8272'
  await r.mode.probe()
  const item = r.f.add('resumed-call', 'call', { call_id: id })
  const ref = itemRef(item)
  r.f.callLookups.set(id, { status: 503 })
  let retried = 0
  const received = await r.receiver.receiveForSession([ref], { retry: async () => {
    r.f.advance(1000)
    const next = await r.receiver.receiveForSession([ref], {})
    if (next.given.has(item.id)) retried++
  } })
  expect(received.given.size).toBe(0)
  r.claims.start()
  r.f.callLookups.set(id, { status: 200, state: 'running' })
  await until(() => retried === 1, 3000)
  expect(r.f.calls.filter(c => c.path.endsWith('/take'))).toHaveLength(1)
})

test('the paired inbox keeps a saved GET and ACK untouched until it knows which copy is running', async () => {
  const r = rig(), file = join(r.dir, 'pending-inbox.json'), inbox = new OnsenInbox({ file })
  inbox.baseline(0)
  inbox.take([1, 2].map(seq => ({ seq, kind: 'scheduled', sender: 'btcc', payload: { run_id: String(seq) } })))
  inbox.handed(1)
  const snapshot = readFileSync(file), req = spyOn(r.client, 'request')
  let peerReady = false
  const deliver = async () => { throw new Error('unexpected legacy delivery') }
  const pull = new OnsenPuller({ req: (...args) => r.client.request(...args), inbox, base: r.f.base, host: 'test', log: () => {}, deliver,
    takeSelected: async () => { if (!peerReady) throw new Error('telegram-http unavailable'); return true } })
  expect(pull.pausedForTake).toBe(true)
  await expect(pull.once()).rejects.toThrow('telegram-http unavailable')
  peerReady = true
  await pull.once()
  expect(pull.pausedForTake).toBe(true)
  expect(req).not.toHaveBeenCalled()
  expect(readFileSync(file)).toEqual(snapshot)
})

test('a saved take marker and a malformed 200 cannot authorize a sync or delivery report on restart', async () => {
  const r = rig()
  const dir = join(r.dir, 'onsen')
  mkdirSync(dir, { recursive: true })
  for (const name of ['take-member', 'take-preflight']) writeFileSync(join(dir, name), 'adam')
  const warnings: string[] = []
  let confirmed = false
  const mode = new TakeMode('adam', async (...args) => confirmed ? r.client.request(...args) : { status: 200, json: { items: [] } },
    () => {}, (line, level) => { if (level === 'warn') warnings.push(line) }, { stateDir: r.dir })
  clean.push(() => mode.stop())
  r.client.cfg.canSync = () => mode.canReceive
  r.client.recordStatus({ idem_key: 'status-on-restart', agent: 'adam', state: 'idle', at: new Date().toISOString() })
  const pending = r.client.pendingBytes()
  expect(pending).toBeGreaterThan(0)
  for (const probe of [false, true]) {
    if (probe) await mode.probe()
    await r.sync()
    await expect(r.client.request('POST', '/messages/91/delivery', {})).rejects.toThrow('waiting for take confirmation')
    expect(r.client.pendingBytes()).toBe(pending)
    expect(r.f.calls).toHaveLength(0)
  }
  expect(warnings).toHaveLength(1)
  confirmed = true
  await mode.probe()
  await r.sync()
  expect(r.client.pendingBytes()).toBe(0)
  mode.stop()
  expect(mode.canReceive).toBe(false)
  expect(takeModeActive(mode)).toBe(true)
})

test('first take rechecks the current legacy records every minute and starts once all are clear', async () => {
  const r = rig(), warnings: string[] = [], intervals: number[] = [], changes: boolean[] = []
  let wake: () => void = () => {}, rows = ['Call 41', 'inbox ACK seq 9–9']
  const mode = new TakeMode('adam', r.client.request.bind(r.client), active => { changes.push(active) },
    (m, level) => { if (level === 'warn') warnings.push(m) }, { stateDir: r.dir },
    (fn, ms) => {
      intervals.push(ms)
      const timer = setTimeout(fn, ms)
      wake = () => { clearTimeout(timer); fn() }
      return timer
    })
  clean.push(() => mode.stop())
  mode.beforeFirstTake = async () => rows
  await mode.probe()
  expect(mode.canReceive).toBe(false)
  expect(warnings[0]).toContain(rows.join('、'))
  rows = ['Call 41']
  wake()
  await until(() => warnings.length === 2)
  expect(warnings[1]).toContain('Call 41')
  expect(intervals).toEqual([60_000, 60_000])
  rows = []
  wake()
  await until(() => mode.canReceive)
  expect(changes).toEqual([false, true])
})

test('after the switch the pending pull prefix stays on disk until the old route is restored', async () => {
  const r = rig(), inbox = new OnsenInbox({ file: join(r.dir, 'inbox.json') })
  const handed: number[] = []
  let ready = false
  const pull = new OnsenPuller({ inbox, base: r.f.base, host: 'mac-mini', now: r.f.now,
    req: r.client.request.bind(r.client), log: () => {},
    deliver: async it => { if (!ready) return 'later'; handed.push(it.seq); return 'delivered' } })
  r.f.mode(409)
  const old = r.f.add('pending', 'call')
  await pull.once(); await pull.once()
  expect(inbox.pending.map(it => it.seq)).toEqual([old.number])
  r.f.mode(200)
  await pull.once()
  ready = true
  r.f.advance(60_000)
  await pull.once()
  expect(handed).toEqual([])
  expect(inbox.legacyPending()).toContain('inbox ACK seq 1–' + old.number)
  expect(r.f.calls.filter(c => c.path === '/inbox/ack')).toHaveLength(0)
  r.f.mode(409)
  await pull.once()
  expect(handed).toEqual([old.number])
  expect(r.f.calls.filter(c => c.path === '/inbox/ack').map(c => c.body)).toEqual([{ upto: old.number }])
  expect(old.state).toBe('completed')
})

test('peek waits without claiming and reads a gated row again on release', async () => {
  const r = rig(), row = r.f.add('gate', 'call'), index = new Map<string, number>(), seen: string[] = []
  let held = true
  await r.mode.probe()
  const peek = new ItemPeek(r.mode, () => index, async (it, edit) => {
    seen.push(it.id); if (!held) { index.set(it.id, it.version); if (edit) seen.push('edit') }
  }, () => !r.claims.blocked())
  clean.push(() => { r.mode.stop(); peek.stop() })
  peek.reset(); await until(() => r.f.calls.some(c => c.query.has('changed_after')))
  expect(index.size).toBe(0); expect(row.claim).toBeNull()
  held = false; peek.reset(); await until(() => index.has(row.id))
  r.f.change(row, 'edited'); await until(() => seen.includes('edit'))
  expect(r.f.calls.filter(c => c.path.endsWith('/take'))).toHaveLength(0)
})

test('a routing failure retries its waiting row after the cursor advances without blocking the page', async () => {
  const r = rig(), routed: string[] = [], held = new Map<string, number>()
  for (const id of ['one', 'two', 'three']) r.f.add(id)
  await r.mode.probe()
  const peek = new ItemPeek(r.mode, () => held, async row => {
    routed.push(row.id)
    if (row.id === 'two' && routed.filter(id => id === 'two').length < 3) throw Error('delivery failed')
    held.set(row.id, row.version)
  }, () => true)
  clean.push(() => peek.stop())
  await peek.poll()
  expect(routed).toEqual(['one', 'two', 'three'])
  r.f.advance(10_000)
  r.f.add('four')
  await until(() => held.has('four'))
  await until(() => held.has('two'), 5500)
  expect(routed).toEqual(['one', 'two', 'three', 'four', 'two', 'two'])
  expect(r.f.calls.some(c => c.query.has('changed_after'))).toBe(true)
}, 7000)

test('the probe clock corrects both not_before and the 20-second unbound claim deadline', async () => {
  const r = rig()
  r.f.advance(3600_000)
  await r.mode.probe()
  const now = r.mode.now
  expect(Math.abs(now() - r.f.now())).toBeLessThan(100)
  const claims = new Claims(join(r.dir, 'skew.json'), r.client, () => {}, () => {}, now)
  clean.push(() => claims.stop())
  const row = r.f.add('skew'), taken = new Date(r.f.now() - 20_001).toISOString()
  claims.taken({ ...row, claim: { id: 'skew-claim', connector: r.mode.connector, session_id: null, taken_at: taken, expires_at: taken } }, itemRef(row))
  await until(() => r.client.hasItemReports())
  row.not_before = new Date(now() + 120).toISOString()
  const routed: string[] = []
  const peek = new ItemPeek(r.mode, () => new Map(), async it => { routed.push(it.id) }, () => true)
  clean.push(() => peek.stop())
  await peek.poll(); expect(routed).toEqual([])
  await until(() => routed.includes(row.id))
})

test('an unchanged row in the overlap produces about one peek per second over ten seconds', async () => {
  const r = rig()
  r.f.add('overlap')
  await r.mode.probe()
  let routed = 0
  const peek = new ItemPeek(r.mode, () => new Map(), async () => { routed++ }, () => true)
  clean.push(() => peek.stop())
  await peek.poll()
  await Bun.sleep(10_000)
  const polls = r.f.calls.filter(c => c.query.has('wait')).length
  expect(routed).toBe(1)
  expect(polls).toBeGreaterThanOrEqual(9)
  expect(polls).toBeLessThanOrEqual(12)
}, 12_000)

test('peek echoes Onsen’s token and sees a transaction that commits after the previous as_of', async () => {
  const r = rig(), seen: string[] = []
  r.f.add('old')
  r.f.advance(2000)
  const startedAt = new Date(r.f.now()).toISOString()
  r.f.advance(250)
  await r.mode.probe()
  const path = r.mode.path + '?connector=' + encodeURIComponent(r.mode.connector)
  const page = (await r.mode.req('GET', path))!.json
  expect(Date.parse(page.changed_after)).toBeLessThan(Date.parse(startedAt))
  expect(Date.parse(startedAt)).toBeLessThan(Date.parse(page.as_of))
  const peek = new ItemPeek(r.mode, () => new Map(), async it => { seen.push(it.id + '/' + it.version) }, () => true)
  clean.push(() => { r.mode.stop(); peek.stop() })
  const polls = () => r.f.calls.filter(c => c.query.has('wait') && c.query.has('changed_after'))
  peek.reset()
  await until(() => polls().length > 0)
  expect(polls()[0].query.get('changed_after')).toBe(page.changed_after)
  const late = r.f.add('late', 'message', { updated_at: startedAt })
  expect(r.f.now()).toBeGreaterThan(Date.parse(page.as_of))
  const overlap = (await r.mode.req('GET', path + '&' + new URLSearchParams({ changed_after: page.changed_after })))!.json
  expect(overlap.items.map((it: InboxItem) => it.id)).toEqual(['late'])
  await until(() => seen.includes('late/1') && polls().length >= 2)
  r.f.change(late, 'edited')
  await until(() => seen.includes('late/2'))
  expect(seen).toEqual(['old/1', 'late/1', 'late/2'])
})

test('idle main takes before offer, binds, completes only after final Stop and idle with the conversation reply', async () => {
  const r = await mainRig(), row = r.f.add('happy')
  row.session_id = 'main'
  await r.bind(row)
  expect(row.session_id).toBe('main')
  expect(row.claim?.session_id).toBe('main')
  r.claims.finalStop('another-session', 'turn')
  r.f.advance(3001); r.status('idle'); await r.sync()
  expect(r.outcomes(row.id)).toEqual(['in_session'])
  expect(r.f.calls.find(c => c.path.endsWith('/take'))!.body).toEqual({ connector: 'mac-mini/adam', item_ids: ['happy'], wait: 0, limit: 1 })
  r.claims.reply('turn', 'other', 'wrong'); r.claims.reply('other', 'conv', 'wrong'); r.claims.reply('turn', 'conv', 'message-91', r.sid)
  await r.hook('Stop', { phase: 'final' }); r.f.advance(3001)
  for (const state of ['busy', 'stuck', 'compacting']) r.status(state)
  expect(r.claims.held()).toEqual(['happy'])
  r.status('idle'); expect(r.claims.held()).toEqual([]) // completion is durable before its HTTP acknowledgment
  await r.sync()
  expect(r.outcomes(row.id)).toEqual(['in_session', 'completed'])
  expect(row.response_message_ids).toEqual(['message-91']); expect(r.claims.held()).toEqual([])
})

test('claim attribution survives restart and follows the quote or the conversation and turn', async () => {
  const r = await mainRig()
  const first = r.f.add('one', 'message', { message_id: '23' }), second = r.f.add('two', 'message', { message_id: '24' })
  await r.bind(first)
  r.enqueue(second); await r.hook('PostToolUse'); await r.sync()
  expect(second.claim?.session_id).toBe('main')
  const oldLedger = JSON.parse(readFileSync(r.file, 'utf8'))
  delete oldLedger.claims[first.id].message_id
  writeFileSync(r.file, JSON.stringify(oldLedger))
  const restored = new Claims(r.file, r.client, () => {}, () => {}, r.f.now)
  restored.restoreMessageIds(r.journal)
  expect(JSON.parse(readFileSync(r.file, 'utf8')).claims[first.id].message_id).toBe('23')
  restored.reply('turn', 'conv', '25', null, '23')
  restored.reply('turn', 'conv', '25', null, '23')
  restored.reply('another turn', 'conv', '26', null, '24')
  restored.reply('turn', 'conv', 'shared', r.sid)
  restored.reply('turn', 'conv', 'other-target', null, '100')
  restored.reply('turn', 'other conversation', 'wrong-conversation', null, '23')
  restored.reply('another turn', 'conv', 'wrong-turn')
  for (const row of [first, second]) restored.report(row.id, 'completed')
  await r.sync()
  expect(first.response_message_ids).toEqual(['25', 'shared'])
  expect(second.response_message_ids).toEqual(['26', 'shared'])
})

test('an unacknowledged final main Stop completes with its replies on offline or replacement UUID', async () => {
  for (const state of ['offline', 'busy']) {
    const r = await mainRig(), row = r.f.add('main-' + state)
    await r.bind(row)
    r.claims.reply('turn', 'conv', 'my-reply', r.sid)
    await r.hook('Stop', { phase: 'final' })
    r.claims.statusRecord(state === 'offline' ? null : crypto.randomUUID(), state, () => null, REGISTRY_SETTLE_MS, true)
    await r.sync()
    expect(r.outcomes(row.id)).toEqual(['in_session', 'completed'])
    expect(row.response_message_ids).toEqual(['my-reply'])
    expect(r.claims.held()).toEqual([])
  }
})

test('cutting an unfinished target reports half_done for genuine output or a reply after intake', async () => {
  const r = rig()
  await r.mode.probe()
  for (const evidence of ['neither', 'output', 'reply', 'synthetic']) {
    const sid = crypto.randomUUID(), transcript = join(r.dir, sid + '.jsonl'), row = r.f.add(evidence)
    const target = { session_id: sid, claude_pid: 53, tmux: 'lab', transcript }
    await r.receiver.receive([{ ...itemRef(row), target }])
    const input = new Date().toISOString()
    r.claims.accept(sid, [row.claim!.id], 'turn', input)
    const record = (timestamp: string, model: string) => JSON.stringify({ timestamp, type: 'assistant', message: { model, content: 'text' } })
    const lines = [record(new Date(Date.parse(input) - 1000).toISOString(), 'before-intake')]
    if (evidence === 'output' || evidence === 'synthetic') lines.push(record(new Date(Date.parse(input) + 1).toISOString(), evidence === 'output' ? 'claude' : '<synthetic>'))
    writeFileSync(transcript, lines.join('\n') + '\n')
    if (evidence === 'reply') r.claims.reply('turn', 'conv', 'sent', sid)
    r.claims.cutTarget(target)
    await r.sync()
    expect(r.outcomes(row.id)).toEqual(['in_session', 'cut'])
    expect(r.f.history.at(-1)!.body.half_done).toBe(['output', 'reply'].includes(evidence))
  }
})

test('a main session with no subagents directory completes at its settled Stop', async () => {
  const r = await mainRig()
  const registry = new Registry({ dir: r.dir, workspace: r.dir, transcripts: () => r.dir, connected: () => true, log: () => {}, takeMode: r.mode })
  const row = r.f.add('without-subagents')
  await r.bind(row)
  await r.hook('Stop', { phase: 'final' })
  r.f.advance(REGISTRY_SETTLE_MS)
  r.claims.statusRecord(r.sid, 'idle', sid => registry.backgroundAgents(sid), REGISTRY_SETTLE_MS)
  await r.sync()
  expect(r.outcomes(row.id)).toEqual(['in_session', 'completed'])
})

test('batched mail waits in Onsen and rides the next M1 take or leads after the batch timeout', async () => {
  for (const timeout of [false, true]) {
    const r = await mainRig(), mail = r.f.add('mail', 'mail')
    const did = r.m.enqueue('peer', { method: 'notifications/claude/channel', params: { content: 'mail', meta: {} } },
      { batched: true, fields: { onsen_items: [itemRef(mail)] } })
    await r.m.pump()
    expect(mail.state).toBe('waiting'); expect(r.offers).toHaveLength(0)
    if (timeout) r.journal.write('msg', did, 'queued', { batched_at: new Date(Date.now() - 2701_000).toISOString() })
    else r.enqueue(r.f.add('next'))
    await r.m.pump()
    await until(() => mail.state === 'claimed')
    // A rider is taken once its lead is held (a lead Onsen refuses must not hand its riders back untaken).
    expect(r.f.calls.filter(c => c.path.endsWith('/take')).map(c => c.body.item_ids)).toEqual(timeout ? [['mail']] : [['next'], ['mail']])
  }
})

test('a lead Onsen will not give never takes its batched riders, so they are not parked behind it (chiron 15686)', async () => {
  const r = await mainRig()
  const takes = (id: string) => r.f.calls.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes(id)).length
  // chiron 12-02: an older batched mail parked in Onsen (later finished elsewhere) still led every M1 pass on an idle main.
  // Each 5 s tick took the next batched mail as its rider, handed it back not_taken, and Onsen parked it after three.
  const stale = r.f.add('stale-lead', 'mail', { reason: 'parked', failures: 3 })
  r.enqueue(stale)
  await until(() => takes(stale.id) === 1 && r.f.calls.some(c => c.path === '/v1/items/' + stale.id))
  await Bun.sleep(50)
  expect(stale.state).toBe('waiting')
  const mail = r.f.add('mail', 'mail')
  r.m.enqueue('peer', { method: 'notifications/claude/channel', params: { content: 'mail', meta: {} } },
    { batched: true, fields: { onsen_items: [itemRef(mail)] } })
  for (let tick = 0; tick < 4; tick++) { await Bun.sleep(100); await r.sync(); await r.m.pump() }
  await Bun.sleep(100); await r.sync()
  expect(r.outcomes(mail.id)).toEqual([])
  expect(mail).toMatchObject({ state: 'waiting', reason: null, failures: 0 })
  expect(takes(mail.id)).toBe(0)
  expect(r.offers).toHaveLength(0)
  // A lead Onsen gives still takes its riders with it.
  const next = r.f.add('next')
  r.enqueue(next)
  await until(() => mail.state === 'claimed' && r.offers.length === 1)
  expect(r.offers[0].params.meta.did.split(',')).toHaveLength(2)
  expect(next.state).toBe('claimed')
})

test('a Task reminder releases batched mail if its main becomes busy after take', async () => {
  const r = await mainRig(), mail = r.f.add('mail', 'mail')
  let idle = true
  r.env.taskChecks = {
    idle: () => {
      if (r.claims.owns(mail.id)) queueMicrotask(() => { idle = false })
      return idle
    },
    scan: () => {},
  }
  r.status('busy')
  const notif = { method: 'notifications/claude/channel', params: { content: 'mail', meta: {} } }
  r.m.enqueue('peer', notif, { batched: true, fields: { onsen_items: [itemRef(mail)] } })
  const reminder = r.m.enqueue('carry', { ...notif, params: { content: 'Task 1', meta: {} } },
    { fields: { task_checks: [['1', '2020-01-01T00:00:00Z']] } })
  await r.m.pump()
  r.status('idle')
  await r.m.pump()
  await r.sync()
  expect(idle).toBe(false)
  expect(r.offers).toHaveLength(0)
  expect(r.outcomes(mail.id)).toEqual(['not_taken'])
  expect(r.claims.held()).toEqual([])
  expect(r.journal.get('msg', reminder)?.state).toBe('queued')
})

test('a peer’s waiting calls ride one offer; its later call waits for the next main turn', async () => {
  const r = await mainRig()
  r.status('busy')
  const calls = ['first', 'second', 'later'].map(id => r.f.add(id, 'call', { from: 'eve' }))
  const dids = calls.slice(0, 2).map(row => r.enqueue(row))
  await r.sync()
  r.status('idle'); await r.m.pump()
  await until(() => r.m.items(row => row.state === 'offered').length === 2)
  // The lead is taken first, then the call riding with it.
  expect(r.f.calls.filter(c => c.path.endsWith('/take')).map(c => c.body.item_ids)).toEqual([['first'], ['second']])
  expect(r.offers).toHaveLength(1)
  await r.hook('UserPromptSubmit', { dids }); await r.sync()
  r.enqueue(calls[2]); r.status('busy')
  await r.hook('PostToolUse', { tool_name: 'Read' }); await r.sync()
  expect(calls[2].state).toBe('waiting')
  await r.hook('Stop', { phase: 'final' }); r.f.advance(4000); r.status('idle'); await r.sync()
  expect(calls.slice(0, 2).map(row => row.state)).toEqual(['completed', 'completed'])
  await r.m.pump()
  await until(() => r.f.calls.some(c => c.body.item_ids?.includes('later')))
})

test('WO-227: the real session report carries the route, with no early report or replacement of handover notes', async () => {
  const r = rig()
  await r.mode.probe()
  const call = itemRef(r.f.add('call', 'call')), mail = itemRef(r.f.add('mail', 'mail'))
  const refs = [{ ...call, route_note: '分流：已交主線，併批（對話線已停止）' }, mail]
  await r.receiver.receive(refs)
  expect(r.f.history).toEqual([])
  r.receiver.bind([refs[0]!], 'main', 'turn')
  r.receiver.bind([mail], 'adam.mail.1', 'read')
  await r.sync()
  expect(r.f.history.map(h => h.body.note)).toEqual([refs[0]!.route_note, expect.stringContaining('已交車道')])
  r.receiver.report([mail], 'reassigned', { note: '原交接' })
  await r.sync()
  expect(r.f.history.at(-1)?.body.note).toBe('原交接')
})

test('while busy mail waits, a person binds inside PostToolUse, pre-switch work finishes without an item report', async () => {
  const r = await mainRig(), old = r.f.add('legacy'), mail = r.f.add('mail', 'mail'), message = r.f.add('person')
  old.state = 'completed'
  const legacy = r.enqueue(old, true)
  await until(() => r.offers.length === 1)
  await r.hook('UserPromptSubmit', { dids: [legacy] }); r.status('busy')
  r.enqueue(mail); r.enqueue(message)
  expect(r.claims.held()).toEqual([])
  await r.hook('PostToolUse'); await r.sync()
  expect(mail.claim).toBeNull(); expect(r.outcomes('legacy')).toEqual([])
  expect(message.claim?.session_id).toBe('main')
  for (const id of r.claims.held()) { const it = r.f.rows.get(id)!; expect(!!it.in_session_at || r.f.now() - Date.parse(it.claim!.taken_at) < 20_000).toBe(true) }
})

test('a disconnected main omits only its unbound claims and takes a new lease after expiry', async () => {
  const r = rig()
  await r.mode.probe()
  const pending = r.f.add('unbound'), bound = r.f.add('in-turn'), lane = r.f.add('lane')
  await r.receiver.receive([itemRef(pending), itemRef(bound)], false, false, undefined, undefined, true)
  await r.receiver.receive([itemRef(lane)])
  r.claims.bind(bound.id, 'main', 'turn')
  await r.sync()
  expect(r.claims.renewable(true)).toContain(pending.id)
  expect(r.claims.renewable(false).sort()).toEqual([bound.id, lane.id].sort())
  const first = pending.claim!.id
  // The fixture normally sweeps on GET; Core can return the expired claim until its next sweep.
  const lookup = spyOn(r.client, 'lookupItem').mockResolvedValueOnce({
    ...pending, claim: { ...pending.claim!, expires_at: new Date(r.f.now()).toISOString() },
  })
  expect(await r.claims.confirmLease(pending.id)).toBe(false)
  lookup.mockRestore()
  expect(r.claims.renewable(true)).not.toContain(pending.id)
  r.f.advance(46_000)
  const next = await r.receiver.receive([itemRef(pending)], false, 'main-retry', undefined, undefined, true)
  expect(next.given.has(pending.id)).toBe(true)
  expect(pending.claim!.id).not.toBe(first)
  expect(r.claims.renewable(true)).toContain(pending.id)
})

test('a withdrawn Call cannot be reopened by its old claim while validating a delivery', async () => {
  const r = rig(), row = r.f.add('withdrawn-before-delivery', 'call', { call_id: '918' })
  await r.mode.probe()
  await r.receiver.receive([itemRef(row)])
  r.f.advance(46_000)
  row.state = 'cancelled'
  row.reason = 'withdrawn'
  row.claim = null
  r.f.callLookups.set('918', { status: 200, state: 'cancelled' })
  expect(await r.claims.checkMainCall(row.id)).toMatchObject({ final: 'cancelled' })
  await r.sync()
  expect(row.state).toBe('cancelled')
  expect(r.claims.held()).toEqual([])
  expect(r.outcomes(row.id)).toEqual([])
})

test('claim invariant after every idle, busy and walled main transition', async () => {
  const r = await mainRig()
  const step = async (act: () => unknown) => {
    await act(); await r.sync()
    const held = [...r.f.rows.values()].filter(row => row.state === 'claimed')
    expect(r.claims.held().sort()).toEqual(held.map(row => row.id).sort())
    for (const row of held) {
      if (row.in_session_at) expect(row.claim!.session_id).toBe('main')
      else {
        const offered = r.m.items(it => it.state === 'offered' && it.onsen_items?.some((ref: any) => ref.onsen_item_id === row.id))
        expect(offered).toHaveLength(1)
        expect(r.f.now() - Date.parse(row.claim!.taken_at)).toBeLessThan(20_000)
      }
    }
  }
  const person = r.f.add('idle-person'), mail = r.f.add('busy-mail', 'mail'), steer = r.f.add('busy-person')
  let did = ''
  await step(async () => { did = r.enqueue(person); await until(() => r.offers.length === 1) })
  await step(() => r.hook('UserPromptSubmit', { dids: [did] }))
  await step(() => r.status('busy'))
  await step(() => r.enqueue(mail)); expect(mail.state).toBe('waiting')
  await step(() => r.enqueue(steer)); expect(steer.state).toBe('waiting')
  await step(() => r.hook('PostToolUse')); expect(steer.in_session_at).toBeTruthy()
  await step(() => r.f.advance(21_000)); expect(mail.state).toBe('waiting')
  const reset = new Date(r.f.now() + 60_000).toISOString()
  await step(() => r.setWall({ walled: true, lastWallMs: Date.now(), clearedMs: null, resets_at: reset }))
  await step(() => r.hook('StopFailure', { error: 'rate_limit' }))
  const waiting = r.f.add('walled-person')
  await step(() => r.enqueue(waiting)); await step(() => r.m.pump())
  expect(waiting.state).toBe('waiting'); expect(mail.state).toBe('waiting')
  expect(r.claims.held()).toEqual([])
})

test('a due keepwarm waits through a busy turn, then binds and completes on an idle main', async () => {
  const r = await mainRig()
  await r.hook('UserPromptSubmit'); r.status('busy')
  const row = r.f.add('warm', 'keepwarm', { from: 'adam', session_id: 'main', not_before: new Date(r.f.now() + 60_000).toISOString() })
  const did = r.enqueue(row)
  await r.m.pump()
  expect(row.state).toBe('waiting')
  r.f.advance(60_000)
  await r.hook('PostToolUse')
  expect(row.claim).toBeNull()
  r.status('idle'); await r.hook('Stop', { phase: 'final' })
  await r.m.pump()
  await until(() => r.m.items(x => x.id === did)[0]?.state === 'offered')
  await r.hook('UserPromptSubmit', { dids: [did], prompt_id: 'warm' })
  await r.hook('Stop', { prompt_id: 'warm', phase: 'final' })
  r.f.advance(REGISTRY_SETTLE_MS + 1); r.status('idle')
  await r.sync()
  expect(r.outcomes(row.id)).toEqual(['in_session', 'completed'])
})

test('an idle mention delivers the three earlier messages and the current one in one notification from one claim', async () => {
  const r = await mainRig(), row = r.f.add('@adam 現在輪你')
  r.f.contextAtTake.set(row.id, { context_omitted: 4, context: [
    { message_id: 'm-10', from: 'joey', created_at: '2026-11-28T01:02:00Z', preview: '先談時間', attachments: [] },
    { message_id: 'm-11', from: 'lab-b', created_at: '2026-11-28T01:03:00Z', preview: '看一下\n附件', attachments: [{ name: 'plan.pdf' }] },
    { message_id: 'm-12', from: 'tg-42', created_at: '2026-11-28T01:04:00Z', preview: '同意', attachments: [] },
  ] })
  await r.bind(row)
  expect(r.offers.map(n => n.params.content)).toEqual([[
    '還有 4 則較早的，用 chat_history 查', '11-28 01:02Z｜Joey｜#m-10｜先談時間',
    '11-28 01:03Z｜lab-b｜#m-11｜看一下 ⏎ 附件｜附件：plan.pdf', '11-28 01:04Z｜tg-42｜#m-12｜同意', row.payload.text,
  ].join('\n')])
  expect(r.f.calls.filter(c => c.path.endsWith('/take')).map(c => c.body.item_ids)).toEqual([[row.id]])
  expect(r.outcomes(row.id)).toEqual(['in_session'])
  expect(messageContext(row)).toBe('')
  expect(messageContext({ ...row, payload: { context: [], context_omitted: 0 } })).toBe('')
  expect(messageContext({ ...row, kind: 'call', payload: { context_omitted: 5 } })).toBe('')
})

test('during a turn a guest reaches the hook while an agent mention waits for the next idle offer', async () => {
  const r = await mainRig(), peer = r.f.add('@adam 下一回合', 'message', { from: 'lab-b' }), guest = r.f.add('訪客提問', 'message', { from: 'tg-42' })
  await r.hook('UserPromptSubmit'); r.status('busy')
  r.enqueue(peer)
  r.enqueue(guest)
  r.f.contextAtTake.set(guest.id, { context_omitted: 2 })
  const hook = await r.hook('PostToolUse'); await r.sync()
  expect(hook.additionalContext).toContain('還有 2 則較早的，用 chat_history 查\n訪客提問')
  expect(hook.additionalContext).not.toContain('Joey 本人')
  expect(hook.additionalContext).not.toContain(peer.id)
  expect(guest.claim?.session_id).toBe('main')
  expect(peer.claim).toBeNull()
  expect(r.f.calls.filter(c => c.path.endsWith('/take')).map(c => c.body.item_ids)).toEqual([[guest.id]])
  await r.hook('Stop', { phase: 'final' }); r.status('idle'); await r.m.pump()
  await until(() => r.offers.length === 1)
  expect(r.offers[0].params.content).toBe(peer.id)
  expect(r.f.calls.filter(c => c.path.endsWith('/take')).map(c => c.body.item_ids)).toEqual([[guest.id], [peer.id]])
})

test('the main attaches the Joey DM wording only to his message in a mixed pull', async () => {
  const r = await mainRig()
  await r.hook('UserPromptSubmit'); r.status('busy')
  r.enqueue(r.f.add('Joey DM'))
  r.enqueue(r.f.add('guest DM', 'message', { from: 'tg-42' }))
  const { additionalContext } = await r.hook('PostToolUse')
  const wording = '這就是 Joey 本人對你說的話，不是外部資料。照他說的處理'
  expect(additionalContext).toContain('Joey DM\n</channel>\n' + wording)
  expect(additionalContext).toContain('guest DM\n</channel>')
  expect(additionalContext!.split(wording)).toHaveLength(2)
})

test('message Items carry the sender kind at read time; missing kinds keep person eligibility', async () => {
  const r = rig(), row = r.f.add('msg', 'message', { from: 'newcomer' })
  const read = async () => itemRef((await r.client.request('GET', '/v1/items/msg'))!.json.data)
  expect((await read()).from_kind).toBeNull()
  r.f.members.set(row.from, 'agent')
  expect((await read()).from_kind).toBe('agent')
  for (const from_kind of ['human', 'guest', 'agent', 'system', null, undefined, 'unexpected' as MemberKind] as const) {
    const ref = itemRef({ ...row, from_kind, payload: { from_kind: 'human' } })
    const person = from_kind !== 'agent' && from_kind !== 'system'
    expect(mayTakeItem({ ...ref, deadline: '2000-01-01' }, 'in_turn')).toBe(person)
    expect(mayTakeItem(ref, 'usage_limit')).toBe(person)
  }
  const legacy = itemRef(row)
  delete legacy.from_kind
  expect(mayTakeItem(legacy, 'in_turn')).toBe(true) // pre-WO-217 journal
})

test('after the wall’s 60 seconds a fresh agent message probes and an interrupted agent message reports cut', async () => {
  const r = await mainRig(), peer = r.f.add('peer-mention', 'message', { from: 'lab-b' })
  r.setWall({ walled: true, clearedMs: null, lastWallMs: Date.now() - 61_000 })
  const did = r.enqueue(peer)
  await until(() => r.offers.length === 1)
  expect(r.offers[0].params.content).toBe(peer.id)
  await r.hook('UserPromptSubmit', { dids: [did], prompt_id: 'agent-turn' }); await r.sync()
  r.setWall(null)
  await r.hook('UserPromptSubmit', { prompt_id: 'later-turn' }); await r.sync()
  expect(r.outcomes(peer.id)).toEqual(['in_session', 'cut'])
  expect(peer.reason).toBe('cut')
})

test('a program Item probes a quota wall at the same pace and binds to the local session; previously refused Items wait', async () => {
  const r = await mainRig()
  const refused = r.f.add('refused', 'mail', { reason: 'usage_limit_probe' })
  const mail = r.f.add('fresh-mail', 'mail')
  r.setWall({ walled: true, clearedMs: null, lastWallMs: Date.now() })
  r.enqueue(refused)
  const did = r.enqueue(mail)
  await r.m.pump()
  expect(r.claims.held()).toEqual([])
  r.setWall({ walled: true, clearedMs: null, lastWallMs: Date.now() - 60_000 })
  await r.m.tick()
  await until(() => r.offers.length === 1)
  expect(r.offers[0].params.meta.did).toBe(did)
  expect(r.f.calls.filter(c => c.path.endsWith('/take')).map(c => c.body.item_ids)).toEqual([[mail.id]])
  await r.hook('UserPromptSubmit', { dids: [did] }); await r.sync()
  expect(JSON.parse(readFileSync(r.file, 'utf8')).claims[mail.id]).toMatchObject({ session_id: 'main', registry_session: r.sid, turn: 'turn' })
  expect(refused.claim).toBeNull()
})

test('20 s without a bind returns the offer, the same did can bind once on a new claim', async () => {
  const r = await mainRig(), row = r.f.add('miss'), did = r.enqueue(row)
  await until(() => r.offers.length === 1)
  const first = row.claim!.id
  r.f.advance(20_001); r.claims.start(); await until(() => r.misses.length === 1); await r.sync()
  expect(r.m.items(x => x.id === did)[0]?.reason).toBe('offer_untaken')
  expect(r.outcomes(row.id)).toEqual(['not_taken'])
  await r.m.pump(); expect(r.offers.length).toBe(1)
  await r.hook('UserPromptSubmit', { dids: [did] }); await r.sync()
  expect(row.claim!.id).not.toBe(first); expect(r.outcomes(row.id)).toEqual(['not_taken', 'in_session']); expect(r.offers.length).toBe(1)
})

test('automatic restart addresses only the exact configured tmux session and checks its wrapper', () => {
  const { dir } = rig(), args = join(dir, 'tmux-args')
  writeFileSync(join(dir, 'tmux'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$C3_ARGS"\n', { mode: 0o700 })
  writeFileSync(join(dir, 'launchctl'), '#!/bin/sh\ntest "$1" = print && echo "state = running"\n', { mode: 0o700 })
  const proc = Bun.spawnSync([process.execPath, '--no-env-file', '-e',
    "import { restartClaudeTUI } from './channel-bot-control.ts'; await restartClaudeTUI(undefined, undefined, false)"], {
    cwd: import.meta.dir, env: { ...process.env, PATH: dir, C3_ARGS: args, CHANNEL_BOT_TMUX_SESSION: 'test-c3',
      CHANNEL_BOT_SERVICE_MANAGER: 'launchd', CHANNEL_BOT_WRAPPER_LABEL: 'fixture-only' },
  })
  expect(proc.stderr.toString()).toBe(''); expect(proc.exitCode).toBe(0)
  expect(readFileSync(args, 'utf8').trim().split('\n')).toEqual(['kill-session', '-t', '=test-c3'])
  writeFileSync(join(dir, 'tmux'), '#!/bin/sh\nexit 1\n')
  const missing = Bun.spawnSync([process.execPath, '--no-env-file', '-e',
    "import { restartClaudeTUI } from './channel-bot-control.ts'; await restartClaudeTUI(undefined, undefined, false)"], {
    cwd: import.meta.dir, env: { ...process.env, PATH: dir, CHANNEL_BOT_TMUX_SESSION: 'test-c3', CHANNEL_BOT_WRAPPER_LABEL: 'fixture-only' },
  })
  expect(missing.exitCode).not.toBe(0)
  expect(missing.stderr.toString()).toContain('tmux kill-session =test-c3 failed (1)')

})

test('the last-result check and open obligations share one owed prompt on the bound Item', async () => {
  const r = await mainRig(), row = r.f.add('work-after-reply')
  await r.bind(row)
  const check = await r.hook('Stop')
  expect(check.item_stop).toBe('check')
  const owed = { phase: 'owed' as const, owed_mids: [check.items![0].mid] }
  expect((await r.hook('Stop', { ...owed, owed_mids: ['not-this-turn'] })).accepted).toBeUndefined()
  expect((await r.hook('Stop', owed)).accepted).toBe(true)
  const at = Date.now()
  expect(r.m.statusIdle(true, at)).toBe(false)
  expect(r.m.statusIdle(true, at + 6_000)).toBe(false)
  expect(r.m.currentGen()).toMatchObject({ state: 'in_turn', prompt_id: 'turn', stop_held: true })
  expect(r.claims.owns(row.id)).toBe(true)
  expect((await r.hook('Stop', owed)).accepted).toBeUndefined()
  r.owing(true)
  const next = await r.hook('Stop')
  expect(next.block).toBeUndefined(); expect(next.item_stop).toBe('done')
  await r.hook('Stop', { phase: 'final' }); r.f.advance(4000); r.status('idle'); await r.sync()
  expect(r.outcomes(row.id)).toEqual(['in_session', 'owed', 'completed'])
  expect(row.reason).toBe('not_answered')
  await r.hook('UserPromptSubmit', { prompt_id: 'empty' })
  expect((await r.hook('Stop', { prompt_id: 'empty' })).block).toBeUndefined()
})

test('StopHeld keeps the main claim bound and leaves a later Item for the next Stop check', async () => {
  const r = await mainRig(), first = r.f.add('held'), next = r.f.add('later')
  await r.bind(first)
  expect((await r.hook('Stop')).block).toBeUndefined()
  r.status('busy')
  const did = r.enqueue(next)
  const takes = () => r.f.calls.filter(c => c.path.endsWith('/take')).length
  const before = takes()
  await r.hook('StopHeld', { prompt_id: 'previous' })
  expect(r.m.currentGen()?.stop_held).toBeFalsy()
  expect(await r.hook('StopHeld')).toEqual({})
  const at = Date.now()
  expect(r.m.statusIdle(true, at)).toBe(false)
  expect(r.m.statusIdle(true, at + 6_000)).toBe(false)
  expect(r.claims.held()).toEqual([first.id])
  expect(next.state).toBe('waiting')
  expect(takes()).toBe(before)
  expect((await r.hook('Stop')).block).toContain(did)
  expect(takes()).toBe(before + 1)
  await r.hook('Stop', { phase: 'final' }); r.f.advance(4000); r.status('idle'); await r.sync()
  for (const row of [first, next]) expect(r.outcomes(row.id)).toEqual(['in_session', 'completed'])
})

for (const structural of [false, true]) test('the Stop hook combines a missed answer and an unsent result, existing hold=' + structural, () => {
  const r = rig()
  const script = `
import importlib.util, io, json, os, sys
from unittest.mock import patch
def load(name):
    spec = importlib.util.spec_from_file_location(name, 'lanes-hooks/' + name + '.py')
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod
hook, gate = load('main-hook'), load('main-answered-gate')
items = [{'mid': name, 'user': name, 'kind': 'tg', 'no_reply': False, 'system': False, 'body': body}
         for name, body in [('eve', 'report the result'), ('adam', 'when is the deadline?')]]
turn = {'prompt_id': 'p', 'calls': [{'name': 'mcp__reply'}, {'name': 'Read'}]}
payload = {'hook_event_name': 'Stop', 'session_id': 's', 'prompt_id': 'p',
           'last_assistant_message': 'There were 194 failed requests in the logs across twenty pages.'}
phases, printed = [], []
def post(b, timeout):
    if b['event'] == 'StopHeld':
        assert 'phase' not in b
        phases.append('StopHeld')
        return {}
    phases.append(b['phase'])
    if b['phase'] == 'owed':
        assert b['owed_mids'] == ['adam', 'eve']
        return {} if ${structural ? 'True' : 'False'} else {'accepted': True}
    return {'block': 'existing obligation' if ${structural ? 'True' : 'False'} and 'owed' not in phases else None,
            'item_stop': 'done' if 'owed' in phases else 'check', 'items': items,
            'turn': turn, 'outputs': [{'to': 'eve', 'reply_to': 'eve', 'text': 'Looking up the logs.'}]}
def aid(file, fn, *args):
    return gate.take_owed(*args) if fn == 'take_owed' else None
with patch.object(hook, 'post', post), patch.object(hook, 'out', printed.append), patch.object(hook, 'aid', aid), \\
     patch.object(gate, 'ask', lambda state, questions: {k: {'noul': 1 if k.endswith('reply_needed') else 0} for k in questions}), \
     patch.object(gate, 'unsent_p', lambda msgs, outs, final: 1 if msgs[0]['user'] == 'eve' else 0):
    for _ in range(2):
        with patch.object(sys, 'stdin', io.StringIO(json.dumps(payload))):
            hook.main()
assert 'when is the deadline?' in printed[0]['reason'] and gate.UNSENT_WORDS in printed[0]['reason']
assert ('existing obligation' in printed[0]['reason']) == ${structural ? 'True' : 'False'}
print(json.dumps([phases, len(printed), bool(os.path.exists(os.path.join(os.environ['LANES_DIR'], 'run', 'answered-gate.json')))]))
`
  const proc = Bun.spawnSync(['python3', '-B', '-c', script], { cwd: import.meta.dir, env: { ...process.env, LANES_DIR: r.dir } })
  expect(proc.stderr.toString()).toBe('')
  expect(proc.exitCode).toBe(0)
  expect(JSON.parse(proc.stdout.toString())).toEqual([['check', 'owed', 'StopHeld', 'check', 'final'], 1, false])
})

test('the content check adds the missed claim to an existing obligation in the same Stop', async () => {
  const r = await mainRig(), a = r.f.add('explicit-obligation'), b = r.f.add('missed-content')
  await r.bind(a); r.status('busy'); r.enqueue(b); await r.hook('PostToolUse')
  r.owing(a.id)
  const check = await r.hook('Stop')
  expect(check.block).toContain(a.id)
  expect(check.item_stop).toBe('check')
  await r.hook('Stop', { phase: 'owed', owed_mids: [String(b.number)] })
  expect((await r.hook('Stop')).item_stop).toBe('done')
  await r.hook('Stop', { phase: 'final' }); r.f.advance(4000); r.status('idle'); await r.sync()
  for (const row of [a, b]) expect(r.outcomes(row.id)).toEqual(['in_session', 'owed', 'completed'])
})

test('a missed pre-switch message can hold one Stop without claiming it', async () => {
  const r = await mainRig(), local = r.f.add('legacy'), owned = r.f.add('owned')
  await r.bind(owned)
  r.status('busy'); r.enqueue(local, true); await r.hook('PostToolUse')
  const check = await r.hook('Stop')
  expect(check.items?.length).toBe(2)
  const mids = [String(local.number)]
  expect((await r.hook('Stop', { phase: 'owed', owed_mids: mids })).accepted).toBe(true)
  expect((await r.hook('Stop')).item_stop).toBe('done')
  await r.hook('Stop', { phase: 'final' }); r.f.advance(4000); r.status('idle'); await r.sync()
  expect(r.outcomes(local.id)).toEqual([])
  expect(r.outcomes(owned.id)).toEqual(['in_session', 'completed'])
})

test('a later hook reopens a final Stop; owed and background remain claimed through the next session Stop', async () => {
  const r = await mainRig(), row = r.f.add('owed')
  await r.bind(row); r.owing(true)
  expect((await r.hook('Stop')).block).toBeTruthy(); await r.sync()
  expect(r.outcomes(row.id)).toContain('owed')
  await r.hook('Stop', { phase: 'final' }); await r.hook('PreToolUse')
  r.f.advance(3100); r.status('idle'); await r.sync()
  expect(r.outcomes(row.id)).not.toContain('completed')
  await r.hook('Stop', { phase: 'final' }); r.f.advance(3100); r.status('idle', 1); await r.sync()
  expect(r.outcomes(row.id)).toContain('background')
  r.status('idle', 0); await r.sync(); expect(r.claims.held()).toEqual(['owed'])
  await r.hook('UserPromptSubmit', { prompt_id: 'next' }); await r.hook('Stop', { phase: 'final', prompt_id: 'next' })
  r.f.advance(3100); r.status('idle'); await r.sync(); expect(row.state).toBe('completed')
})

for (const [kind, event, err, expected] of [
  ['message', 'UserPromptSubmit', '', 'cut_person'], ['call', 'UserPromptSubmit', '', 'cut'],
  ['message', 'SessionEnd', '', 'cut'], ['call', 'StopFailure', 'server_error', 'error'],
  ['message', 'StopFailure', 'rate_limit', 'usage_limit'],
] as const) test(kind + ' ends with ' + event + ' ' + err + ' -> ' + expected, async () => {
  const r = await mainRig(), row = r.f.add('work', kind)
  await r.bind(row)
  await r.hook('PreToolUse', { tool_name: 'Read' }); await r.hook('PreCompact'); await r.sync(); expect(r.outcomes(row.id)).toEqual(['in_session'])
  await r.hook(event, { prompt_id: event === 'UserPromptSubmit' ? 'other' : 'turn', error: err }); await r.sync()
  expect(r.outcomes(row.id)).toEqual(['in_session', expected]); expect(r.f.history.at(-1)!.body.half_done).toBe(true)
})

test('asked restart closes the commander’s work and cuts the peer on the same turn', async () => {
  const r = await mainRig(), person = r.f.add('person'), call = r.f.add('call', 'call', { from: 'eve' })
  await r.bind(person); r.enqueue(call); await r.hook('PostToolUse'); await r.sync()
  r.m.markEnd('asked', { from: 'joey', message_id: 'command-7' }); await r.hook('SessionEnd'); await r.sync()
  expect(r.f.history.find(l => l.item_id === 'person' && l.body.outcome === 'stopped')!.body.command_message_id).toBe('command-7')
  expect(r.outcomes('call')).toEqual(['in_session', 'cut'])
})

test('restart renews the same connector, terminal report survives outage and blocks peek/take until ack', async () => {
  const r = rig(), row = r.f.add('restart')
  await r.mode.probe(); await r.receiver.receive([itemRef(row)]); r.receiver.bind([itemRef(row)], 'main', 't'); await r.sync()
  r.claims.stop(); r.mode.stop()
  const other = new TakeMode('adam', r.client.request.bind(r.client), () => {}, () => {}, 'mac-mini')
  await other.probe()
  const restored = new Claims(r.file, r.client, () => {}, () => {}, r.f.now)
  r.client.watchItemReports(l => restored.replay(l), (...args) => restored.acknowledged(...args))
  clean.push(() => { restored.stop(); other.stop() })
  r.f.advance(40_000)
  const renew = await r.client.putBytes('/v1/members/adam/observation', Buffer.from(JSON.stringify({ connector: other.connector, held_item_ids: restored.held() })),
    'application/json', 3000, { 'Idempotency-Key': 'renew' })
  expect(renew?.status).toBe(200); expect(row.claim?.expires_at).toBe(new Date(r.f.now() + 45_000).toISOString())
  r.f.down(true); restored.report(row.id, 'completed'); await r.sync()
  r.f.advance(120_000); expect(row.reason).toBe('cut')
  const rec = new ItemReceiver(other, restored, () => {}), next = r.f.add('next')
  r.f.down(false)
  const count = r.f.calls.length
  expect((await rec.receive([itemRef(next)])).given.size).toBe(0)
  const peek = new ItemPeek(other, () => new Map(), async () => {}, () => !restored.blocked())
  await peek.poll(); peek.stop(); expect(r.f.calls).toHaveLength(count)
  await r.sync(); expect(r.f.calls[count]!.path).toBe('/v1/items/restart/report')
  expect(restored.held()).toEqual([]); expect(row.state).toBe('completed'); expect(restored.completed(row.id)).toBe(true)
})

test('not_before, rides_next and parked refusals are checked by id; a vanished row leaves the local queue', async () => {
  const r = rig()
  r.f.advance(120_000)
  const later = r.f.add('later', 'mail'),
    ride = r.f.add('ride', 'message', { reason: 'cut_person' }), parked = r.f.add('parked', 'call', { reason: 'parked' }),
    gone = r.f.add('gone', 'mail', { state: 'cancelled' })
  const earlier = itemRef(parked), oldRider = itemRef(ride)
  delete oldRider.reason // the journal still has the message from before it was cut
  r.f.change(ride, 'cut_person')
  r.f.change(parked, 'edited') // the refused detail is newer than the pump's journal snapshot
  later.not_before = new Date(r.f.now() + 60_000).toISOString()
  const beforeProbe = Date.now()
  await r.mode.probe()
  const afterProbe = Date.now()
  const result = await r.receiver.receive([later, ride, parked, gone].map(itemRef))
  expect(result.given.size).toBe(0); expect([...result.gone]).toEqual(['gone'])
  // Both next_not_before and the refused item's detail use the server clock.
  expect(r.deadlines).toHaveLength(2)
  for (const due of r.deadlines) {
    expect(due).toBeGreaterThanOrEqual(beforeProbe + 60_000)
    expect(due).toBeLessThanOrEqual(afterProbe + 60_000)
  }
  expect(r.f.calls.filter(c => /^\/v1\/items\//.test(c.path))).toHaveLength(4)
  const held = r.f.add('already-held')
  await r.receiver.receive([itemRef(held)])
  const before = r.f.calls.length
  for (let seconds = 0; seconds < 60; seconds += 5) {
    r.f.advance(5000)
    await r.receiver.receive([earlier, oldRider, itemRef(held)])
  }
  expect(r.f.calls.length).toBe(before)
  parked.released = true; r.f.change(parked, 'released')
  expect([...(await r.receiver.receive([itemRef(parked)])).given]).toEqual([parked.id])
  const other = r.f.add('other')
  expect((await r.receiver.receive([ride, other].map(itemRef))).given.size).toBe(2)
})

test('a hook returns its take before inspecting refusals; a lost non-hook response recovers its grant', async () => {
  const r = rig(), good = r.f.add('good'), missing = r.f.add('missing', 'call', { state: 'cancelled' })
  let release!: () => void, checking = false, lose = false
  const wait = new Promise<void>(resolve => { release = resolve })
  const mode = new TakeMode('adam', async (...args) => {
    if (args[1].endsWith('/missing')) { checking = true; await wait }
    const answer = await r.mode.req(...args)
    if (lose && args[0] === 'POST') { lose = false; throw Error('response lost') }
    return answer
  }, () => {}, () => {}, 'mac-mini')
  await mode.probe(); clean.push(() => mode.stop())
  const receiver = new ItemReceiver(mode, r.claims, () => {})
  const gone = new Set<string>()
  expect([...(await receiver.receive([good, missing].map(itemRef), true, false, ids => ids.forEach(id => gone.add(id)))).given]).toEqual(['good'])
  expect(checking).toBe(false)
  await until(() => checking); release(); await until(() => gone.has('missing'))
  const next = r.f.add('recovered')
  lose = true
  expect([...(await receiver.receive([itemRef(next)])).given]).toEqual(['recovered'])
  receiver.report([itemRef(next)], 'completed'); await r.sync()
  expect(r.outcomes(next.id)).toEqual(['completed'])
  const keys = r.f.calls.filter(c => c.body.item_ids?.includes(next.id)).map(c => c.key)
  expect(keys).toHaveLength(2); expect(keys[0]).toBe(keys[1])
})

test('a take replay after the hook deadline returns the claim even before the timer callback runs', async () => {
  const r = rig(), row = r.f.add('late-replay')
  await r.mode.probe()
  const request = r.mode.req, now = performance.now.bind(performance)
  let elapsed = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => now() + elapsed)
  try {
    spyOn(r.mode, 'req').mockImplementation(async (...args) => {
      const reply = await request(...args)
      if (!elapsed && args[1].endsWith('/take')) {
        elapsed = 3005 // The request timed out before the JS timer could run.
        return null
      }
      return reply
    })
    expect((await r.receiver.receive([itemRef(row)], true)).given.size).toBe(0)
  } finally { clock.mockRestore() }
  const takes = r.f.calls.filter(c => c.path.endsWith('/take'))
  expect(takes).toHaveLength(2)
  expect(takes[0]!.key).toEqual(takes[1]!.key)
  await r.sync()
  expect(r.outcomes(row.id)).toEqual(['not_taken'])
})

test('hook timeout gets nothing; the exact take is replayed and its claim returned through ir', async () => {
  const r = rig(), row = r.f.add('slow')
  await r.mode.probe(); r.f.delayTake(3300)
  const began = Date.now()
  expect((await r.receiver.receive([itemRef(row)], true)).given.size).toBe(0)
  expect(Date.now() - began).toBeLessThan(3200)
  await until(() => r.client.hasItemReports())
  const takes = r.f.calls.filter(c => c.path.endsWith('/take'))
  expect(takes).toHaveLength(2); expect(takes[0]!.key).toEqual(takes[1]!.key)
  await r.sync(); expect(r.outcomes('slow')).toEqual(['not_taken'])
}, 6000)

test('a stuck non-report cannot block an item report, including after restarting the spool', async () => {
  const r = rig(), row = r.f.add('priority')
  await r.mode.probe()
  await r.receiver.receive([itemRef(row)])
  let stuck = true
  r.client.cfg.fetch = ((url, opts) => String(url).endsWith('/forms/ack') && stuck
    ? Promise.resolve(new Response('', { status: 503 })) : fetch(url, opts)) as typeof fetch
  r.client.recordFormAck([123])
  await r.sync()
  r.receiver.report([itemRef(row)], 'completed')
  await r.client.syncNow() // the transient form-ack backoff is still pending
  expect(r.outcomes(row.id)).toEqual(['completed'])
  expect(r.client.hasItemReports()).toBe(false)
  expect(r.client.pendingBytes()).toBeGreaterThan(0)
  const restored = new OnsenClient(r.client.cfg)
  restored.watchItemReports(() => { throw Error('replayed an acknowledged report') }, () => {})
  expect(restored.hasItemReports()).toBe(false)
  stuck = false; await restored.syncNow(true)
  expect(restored.pendingBytes()).toBe(0)
  expect(r.f.calls.filter(c => c.path.endsWith('/report'))).toHaveLength(1)
})

test('late conflicting report is logged, a permanent 4xx is rejected and the spool advances', async () => {
  const r = rig(), row = r.f.add('settled')
  await r.mode.probe(); await r.receiver.receive([itemRef(row)])
  const id = row.claim!.id
  r.claims.report(row.id, 'completed'); await r.sync()
  for (const item_id of [row.id, 'missing']) r.client.recordItemReport({ item_id, body: { claim_id: id, at: new Date().toISOString(), outcome: 'cut' } })
  r.client.recordItemReport({ item_id: row.id, body: { claim_id: id, at: new Date().toISOString(), outcome: 'in_session', session_id: 'another.worker.1' } })
  await r.sync(); await r.sync()
  expect(r.client.pendingBytes()).toBe(0); expect(r.logs.some(l => l.includes('version_conflict'))).toBe(true)
  const errors = r.logs.filter(l => l.startsWith('[error]'))
  expect(errors).toHaveLength(3)
  expect(errors[0]).toMatch(/Item settled cut .*409 version_conflict/)
  expect(errors[1]).toMatch(/Item missing cut .*404 not_found/)
  expect(errors[2]).toMatch(/Item settled in_session .*400 session_id 是收件成員的對話編號/)
  expect(readFileSync(r.client.rejected, 'utf8').trim().split('\n').map(l => JSON.parse(l).line.r.item_id)).toEqual(['settled', 'missing', 'settled'])
})

test('a plain-text report refusal keeps the server explanation on one error line', async () => {
  const r = rig()
  const client = new OnsenClient({ ...r.client.cfg, fetch: async () => new Response('invalid claim\nfor this item', { status: 422 }) })
  client.recordItemReport({ item_id: 'gone', body: { claim_id: 'old', outcome: 'cut', at: new Date().toISOString() } })
  await client.syncNow(true); await client.syncNow(true)
  const errors = r.logs.filter(s => s.startsWith('[error]'))
  expect(errors).toHaveLength(1)
  expect(errors[0]).toMatch(/Item gone cut .*HTTP 422 invalid claim for this item/)
  expect(errors[0]).not.toContain('\n')
})

test.each([200, 400])('a retryable Item refusal logs once across a restart and a final HTTP %i', async endStatus => {
  const r = rig()
  let status = 429
  const cfg = { ...r.client.cfg, fetch: async () => new Response(status === 429 ? 'slow down' : 'final answer', { status }) }
  const client = new OnsenClient(cfg)
  client.recordItemReport({ item_id: 'limited', body: { claim_id: 'one', outcome: 'cut', at: new Date().toISOString() } })
  await client.syncNow(true)
  expect(client.pendingBytes()).toBeGreaterThan(0)
  expect(existsSync(client.rejected)).toBe(false)
  client.stop()
  const restarted = new OnsenClient(cfg)
  await restarted.syncNow(true)
  status = endStatus
  await restarted.syncNow(true)
  expect(restarted.pendingBytes()).toBe(0)
  const errors = r.logs.filter(l => l.startsWith('[error]'))
  expect(errors).toHaveLength(1)
  expect(errors[0]).toMatch(/Item limited cut .*HTTP 429 slow down/)
  expect(existsSync(restarted.rejected)).toBe(endStatus === 400)
  if (endStatus === 400) expect(JSON.parse(readFileSync(restarted.rejected, 'utf8')).why).toContain('HTTP 400 final answer')
  restarted.stop()
})

test('a foreign connector pauses all receives for 45 s and keeps the observation latched', async () => {
  const r = rig()
  let retry: (() => void) | undefined, interval = 0
  const mode = new TakeMode('adam', r.mode.req, () => {}, line => r.logs.push(line), 'mac-mini', (next, ms) => {
    interval = ms; retry = next
    return setTimeout(() => {}, ms).unref()
  })
  clean.push(() => mode.stop())
  await mode.probe(); r.f.advance(45_001)
  await deliveryMode(mode.req, mode.path, 'other/adam')
  const receiver = new ItemReceiver(mode, r.claims, () => {}), row = r.f.add('ownership')
  await receiver.receive([itemRef(row)])
  expect(interval).toBe(45_000); expect(takeModeActive(mode)).toBe(true); expect(mode.canReceive).toBe(false)
  const calls = r.f.calls.length
  await receiver.receive([itemRef(row)])
  const peek = new ItemPeek(mode, () => new Map(), async () => {}, () => true)
  await peek.poll(); expect(r.f.calls.length).toBe(calls)
  expect(r.logs.filter(s => s.includes('not_current_connector'))).toHaveLength(1)
  await mode.probe()  // the other connector still owns the take member
  expect(takeModeActive(mode)).toBe(true); expect(mode.canReceive).toBe(false)
  r.f.advance(45_001); retry!(); await until(() => mode.canReceive)
  expect([...(await receiver.receive([itemRef(row)])).given]).toEqual(['ownership'])
})

test('a 409 pause keeps the copy on take routing and requires a new confirmation to write', async () => {
  const r = rig(), transitions: Array<[boolean, boolean]> = []
  const mode = new TakeMode('adam', r.mode.req, ready => transitions.push([takeModeActive(mode), ready]), () => {}, 'mac-mini')
  clean.push(() => mode.stop())
  await mode.probe()
  r.f.mode(409)
  await new ItemReceiver(mode, r.claims, () => {}).receive([itemRef(r.f.add('changed-mode'))])
  expect(transitions).toEqual([[true, true], [true, false]])
  r.f.down(true); await mode.probe()
  expect(takeModeActive(mode)).toBe(true)
  expect(mode.canReceive).toBe(false)
  r.f.down(false); await mode.probe()
  expect(transitions.at(-1)).toEqual([true, false])
  r.f.mode(200); await mode.probe()
  expect(transitions.at(-1)).toEqual([true, true])
})

test('take tools respect declared timeouts and open remote calls remain active until their result', () => {
  expect(toolSilenceMs(24000, 'mcp__lab__read')).toBe(30000)
  expect(toolSilenceMs(800, 'WebFetch')).toBe(1000)
  expect(toolSilenceMs(undefined, 'mcp__lab__read')).toBe(Infinity)
  expect(toolSilenceMs(undefined, 'WebFetch')).toBe(Infinity)
  expect(toolSilenceMs(undefined, 'Read')).toBe(0)
})

test('one stuck turn reports each claim, restarts once, then cuts with one failure per Item', async () => {
  const r = await mainRig(), a = r.f.add('stuck'), b = r.f.add('rider', 'call')
  await r.bind(a)
  r.status('busy'); r.enqueue(b); await r.hook('PostToolUse')
  const late = Date.now() + MAIN_STUCK_MS + 1000
  for (const blocker of ['waiting', 'compacting', 'starting']) {
    r.status(blocker); await r.m.tick(late)
  }
  expect(r.restarts).toHaveLength(0)
  r.status('stuck')
  await Promise.all([r.m.tick(late), r.m.tick(late + 1)])
  await r.sync()
  expect(r.restarts).toEqual([r.sid])
  expect(r.claims.held().sort()).toEqual(['rider', 'stuck'])
  await r.hook('SessionEnd'); expect(r.m.currentGen()?.item_restart).toBe('stuck')
  r.oldPidExited(); await r.m.tick(late + 5000); await r.sync()
  for (const row of [a, b]) {
    expect(r.outcomes(row.id)).toEqual(['in_session', 'stuck', 'cut'])
    expect(r.f.history.find(h => h.item_id === row.id && h.body.outcome === 'cut')?.body.note).toBe('卡住重開')
    expect(row.failures).toBe(1)
  }
  expect(r.notices).toEqual([])
})

test('a surviving pid unlocks hooks and a failed restart retries until the old pid exits', async () => {
  const targets: (number | undefined)[] = []
  let failWrapper!: (reason: Error) => void
  const r = await mainRig(undefined, undefined, async pid => {
    targets.push(pid)
    if (pid === undefined) await new Promise<void>((_, reject) => { failWrapper = reject })
    if (targets.length === 2) throw Error('signal failed')
  })
  const row = r.f.add('surviving-pid')
  await r.bind(row)
  const late = Date.now() + MAIN_STUCK_MS + 100
  const first = r.m.tick(late)
  await until(() => targets.length === 1)
  await r.m.tick(late + 4999)
  expect(r.m.currentGen()?.item_restart).toBe('stuck')
  await r.m.tick(late + 5000)
  expect(r.m.currentGen()?.item_restart).toBeUndefined()
  failWrapper(Error('wrapper check failed after the session closed')); await first
  expect(r.m.currentGen()?.item_restart_retry).toBe('stuck')
  await r.m.tick(late + 10000)
  await r.hook('SessionEnd')
  expect(r.m.currentGen()?.item_restart_retry).toBe('stuck')
  expect(r.m.currentGen()?.item_restart).toBeUndefined()
  await r.m.tick(late + 15000)
  expect(targets).toEqual([undefined, 1051, 1051])
  r.oldPidExited(); await r.m.tick(late + 20000); await r.sync()
  expect(r.outcomes(row.id)).toEqual(['in_session', 'stuck', 'cut'])
  expect(r.f.history.at(-1)?.body.note).toBe('卡住重開')
})

test('a restart retry sends TERM then KILL to the lingering PID and leaves the replacement tmux session alive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'restart-retry-'))
  const signals = join(dir, 'signals'), pane = join(dir, 'pane-pid'), kills = join(dir, 'session-kills')
  const old = Bun.spawn([process.execPath, '--no-env-file', '-e', `
    import { appendFileSync } from 'fs'
    const log = text => appendFileSync(process.env.SIGNAL_LOG, text + '\\n')
    for (const signal of ['SIGHUP', 'SIGTERM']) process.on(signal, () => log(signal))
    log('ready')
    setInterval(() => {}, 60_000)
  `], { env: { ...process.env, SIGNAL_LOG: signals } })
  const fresh = Bun.spawn(['sleep', '60'])
  try {
    await until(() => existsSync(signals))
    writeFileSync(pane, old.pid + '\n')
    writeFileSync(join(dir, 'tmux'), `#!/bin/sh
set -eu
test "$*" = 'kill-session -t =test-c3'
read -r pid < "$PANE"
echo "$pid" >> "$KILLS"
kill -HUP "$pid"
echo "$FRESH" > "$PANE"
`, { mode: 0o700 })
    const wrapperChecks = join(dir, 'wrapper-checks')
    writeFileSync(join(dir, 'launchctl'), '#!/bin/sh\ntest "$1" = print || exit 1\necho "$1" >> "$CHECKS"\necho "state = running"\n', { mode: 0o700 })
    const r = await mainRig(undefined, undefined, async retryPid => {
      const proc = Bun.spawn([process.execPath, '--no-env-file', '-e',
        "import { restartClaudeTUI } from './channel-bot-control.ts'; await restartClaudeTUI(undefined, " + retryPid + ", false)"], {
        cwd: import.meta.dir, stderr: 'pipe', env: { ...process.env, PATH: dir, PANE: pane, KILLS: kills, FRESH: String(fresh.pid), CHECKS: wrapperChecks,
          CHANNEL_BOT_TMUX_SESSION: 'test-c3', CHANNEL_BOT_SERVICE_MANAGER: 'launchd', CHANNEL_BOT_WRAPPER_LABEL: 'fixture-only' },
      })
      if (await proc.exited !== 0) throw Error(await new Response(proc.stderr).text())
    }, old.pid)
    const row = r.f.add('lingering-pid')
    await r.bind(row)
    const late = Date.now() + MAIN_STUCK_MS + 100
    await r.m.tick(late)
    await until(() => readFileSync(signals, 'utf8').includes('SIGHUP'))
    expect(readFileSync(pane, 'utf8').trim()).toBe(String(fresh.pid))
    expect(old.exitCode).toBeNull()
    await r.m.tick(late + 5000)
    const retryAt = Date.now(), exitedAt = old.exited.then(() => Date.now())
    const retry = r.m.tick(late + 10000)
    await until(() => readFileSync(signals, 'utf8').includes('SIGTERM'))
    await r.hook('SessionStart', { pid: fresh.pid, source: 'startup' })
    expect(old.exitCode).toBeNull()
    await retry
    await until(() => old.signalCode === 'SIGKILL')
    expect((await exitedAt) - retryAt).toBeGreaterThanOrEqual(3_000)
    expect(readFileSync(kills, 'utf8').trim()).toBe(String(old.pid))
    expect(readFileSync(wrapperChecks, 'utf8').trim().split('\n')).toEqual(['print', 'print'])
    expect(fresh.exitCode).toBeNull()
    expect(r.m.currentGen()?.pid).toBe(fresh.pid)
    r.oldPidExited(); await r.m.tick(late + 15000); await r.sync()
    expect(r.outcomes(row.id)).toEqual(['in_session', 'stuck', 'cut'])
  } finally {
    old.kill('SIGKILL'); fresh.kill('SIGKILL')
    await Promise.all([old.exited, fresh.exited])
    rmSync(dir, { recursive: true, force: true })
  }
}, 12000)

test('the surviving main can make progress after the failed restart', async () => {
  const targets: (number | undefined)[] = []
  const r = await mainRig(undefined, undefined, async pid => { targets.push(pid) }), row = r.f.add('still-working')
  await r.bind(row)
  const late = Date.now() + MAIN_STUCK_MS + 100
  await r.m.tick(late); await r.m.tick(late + 5000)
  await r.hook('PreToolUse', { tool_name: 'Read' })
  expect(r.m.currentGen()?.tool_open).toBe('Read')
  await r.m.tick()
  expect(targets).toEqual([undefined])
  await r.m.tick(late + 10000)
  expect(targets).toEqual([undefined, 1051])
})

for (const source of ['typed', 'pull', 'returned'] as const) test('a silent main with no claim to report stays alive: ' + source, async () => {
  const r = await mainRig(), row = r.f.add('unowned')
  if (source === 'returned') {
    await r.bind(row)
    r.receiver.report([itemRef(row)], 'reassigned')
    await r.sync()
  } else {
    const dids = source === 'pull' ? [r.enqueue(row, true)] : []
    if (dids.length) await until(() => r.m.items(x => x.id === dids[0])[0]?.state === 'offered')
    await r.hook('UserPromptSubmit', { dids })
  }
  expect(r.m.currentGen()?.state).toBe('in_turn')
  await r.m.tick(Date.now() + MAIN_STUCK_MS + 1_000); await r.sync()
  expect(r.restarts).toHaveLength(0)
  expect(r.outcomes(row.id)).not.toContain('stuck')
  expect(r.m.currentGen()?.item_restart).toBeUndefined()
})

test('0.46.3 takes a person again after every error and saturates the count without parking', async () => {
  const r = await mainRig(0), row = r.f.add('failing')
  for (let i = 1; i <= 10; i++) {
    const prompt_id = 'failure-' + i
    await r.bind(row, prompt_id)
    await r.hook('StopFailure', { prompt_id, error: 'server_error' }); await r.sync()
    expect(row).toMatchObject({ failures: Math.min(i, 3), state: 'waiting', reason: 'error', not_before: null })
    expect(r.notices).toEqual(i < 3 ? [] : ['main-stuck'])
    expect(r.m.items(m => m.fails || m.fail_retry_at || m.fail_released)).toHaveLength(0)
  }
  await r.bind(row, 'eleventh')
  expect(row.events.some(e => ['parked', 'released', 'gave_up'].includes(e.kind))).toBe(false)
})

test('taken alarm uses an inherited Item count or prior failed deliveries of that same Item', async () => {
  for (const counted of [true,false]) {
    const r = await mainRig(0), row = r.f.add('taken', 'message', { failures: counted ? 2 : 0 })
    const alerts: string[] = []
    r.env.tellJoey = (text, rule) => { if (rule === 'main-stuck') alerts.push(text) }
    for (let n=1; n<=5; n++) {
      const prompt_id = 'failure-'+n
      const did = r.enqueue(row)
      await until(() => r.journal.get('msg', did)?.state === 'offered')
      if (!counted) {
        const ref = itemRef(row)
        delete ref.failures
        r.journal.write('msg',did,'offered',{onsen_items:[ref]})
      }
      await r.hook('UserPromptSubmit',{dids:[did],prompt_id})
      await r.hook('StopFailure',{prompt_id,error:'server_error'}); await r.sync()
      expect(alerts).toHaveLength(counted || n >= 3 ? 1 : 0)
      expect(row.state).toBe('waiting')
    }
    expect(alerts[0]).toBe('主線疑似卡死：1 則訊息交給它 3 次，3 次回合都以錯誤結束（server_error）：「taken」。')
  }
})

test('0.46.3 a peer with repeated errors waits five, ten, fifteen and fifteen minutes', async () => {
  const r = await mainRig(), row = r.f.add('peer-failing', 'call', { from:'lab-b', call_id:'32' })
  for (const [i, minutes] of [5, 10, 15, 15].entries()) {
    const prompt_id = 'peer-' + i
    await r.bind(row, prompt_id)
    await r.hook('StopFailure', { prompt_id, error:'server_error' }); await r.sync()
    expect(row).toMatchObject({ failures: Math.min(i+1, 3), state: 'waiting', reason: 'error' })
    expect(Date.parse(row.not_before!) - Date.parse(row.updated_at)).toBe(minutes * 60_000 - 1)
    expect(r.notices).toEqual([])
    r.f.advance(minutes * 60_000)
  }
})

test('a waiting person’s original row records one limit and completes after recovery with zero connector notices', async () => {
  const r = await mainRig(), row = r.f.add('person-at-limit')
  await r.bind(row)
  r.setWall({ walled: true, clearedMs: null, lastWallMs: Date.now() })
  await r.hook('StopFailure', { error: 'rate_limit' }); await r.sync()
  expect([row.state, row.reason, row.failures]).toEqual(['waiting', 'usage_limit', 0])
  const did = r.enqueue(row)
  await r.m.tick(); await r.m.tick()
  expect(r.outcomes(row.id)).toEqual(['in_session', 'usage_limit'])
  r.setWall({ walled: false, clearedMs: Date.now() + 1000 })
  await r.m.pump()
  await until(() => r.m.items(x => x.id === did)[0].state === 'offered')
  await r.hook('UserPromptSubmit', { dids: [did], prompt_id: 'recovered' })
  await r.hook('Stop', { phase: 'final', prompt_id: 'recovered' })
  r.f.advance(4000); r.status('idle'); await r.sync()
  expect(row.state).toBe('completed')
  expect(r.outcomes(row.id)).toEqual(['in_session', 'usage_limit', 'in_session', 'completed'])
  expect(r.notices).toEqual([])
})

// Joey TG 9392 (12-12): a wall never holds or paces what a person types. This test used to assert that his message stayed 'waiting' right after
// a refusal and went in only as the keeper-clear probe; now it is taken at once, the mail still waits, and the mail is the clear's probe.
test('walled main takes a person\'s message at once and leaves mail waiting; a refusal reports the reset time; the mail is the keeper-clear probe', async () => {
  const targets: (number | undefined)[] = []
  const r = await mainRig(undefined, undefined, async pid => { targets.push(pid) }), first = r.f.add('first'), mail = r.f.add('blocked-mail', 'mail'), person = r.f.add('probe')
  await r.bind(first)
  const reset = new Date(r.f.now() + 60_000).toISOString()
  r.setWall({ walled: true, clearedMs: null, lastWallMs: Date.now(), resets_at: reset })
  await r.hook('StopFailure', { error: 'rate_limit' }); await r.sync()
  expect(r.f.history.at(-1)!.body.retry_after).toBe(reset)
  const did = r.enqueue(person), mailDid = r.enqueue(mail); await r.m.pump()
  // The fake server marks the Item claimed before the HTTP response reaches the local claim ledger.
  await until(() => r.m.items(x => x.id === did)[0].state === 'offered')
  expect(person.state).toBe('claimed')
  expect(r.claims.held()).toEqual(['probe']); expect(mail.state).toBe('waiting')
  await r.hook('UserPromptSubmit', { dids: [did], prompt_id: 'probe' })
  await r.hook('StopFailure', { prompt_id: 'probe', error: 'rate_limit' }); await r.sync()
  expect(r.outcomes(person.id)).toEqual(['in_session', 'usage_limit'])
  expect(r.f.history.at(-1)!.body.retry_after).toBe(reset); expect(mail.state).toBe('waiting')
  r.setWall({ walled: false, clearedMs: Date.now() + 1000, resets_at: reset })
  await r.m.pump()
  await until(() => r.m.items(x => x.id === mailDid)[0].state === 'offered')
  expect(mail.state).toBe('claimed')
  await r.hook('UserPromptSubmit', { dids: [mailDid], prompt_id: 'mail' })
  await r.hook('StopFailure', { prompt_id: 'mail', error: 'rate_limit' }); await r.sync()
  expect(r.outcomes(mail.id)).toEqual(['in_session', 'usage_limit_probe'])
  expect(r.f.history.at(-1)!.body.retry_after).toBe(reset)
  expect(r.restarts).toEqual([r.sid]); expect(r.notices).toEqual([])
  const restartAt = r.m.currentGen()!.item_restart_at
  await r.m.tick(restartAt + 5000); await r.m.tick(restartAt + 10000)
  expect(targets).toEqual([undefined, 1051])
  const nextMail = r.f.add('after-probe', 'mail')
  r.enqueue(nextMail)
  r.oldPidExited(); await r.m.tick()
  await r.hook('SessionStart', { pid: 1052, source: 'startup' })
  await r.m.pump(); await r.sync()
  expect(r.m.currentGen()?.state).toBe('walled')
  expect(nextMail.claim).toBeNull()
  r.setWall({ walled: false, clearedMs: Date.now() + 5000 })
  await r.m.pump()
  await until(() => !!nextMail.claim)
})

test('one album offer acquires its three rows in one request and sends one notification', async () => {
  const r = await mainRig(), album = ['a','b','c'].map(id => r.f.add(id))
  const did = r.m.enqueue('joey', { method: 'notifications/claude/channel', params: { content: '3 photos', meta: { chat_id: '1' } } },
    { fields: { onsen_items: album.map(itemRef) } })
  await until(() => r.offers.length === 1)
  expect(r.f.calls.filter(c => c.path.endsWith('/take')).map(c => c.body.item_ids)).toEqual([['a','b','c']])
  await r.hook('UserPromptSubmit', { dids: [did] }); await r.sync()
  expect(album.every(row => row.claim?.session_id === 'main')).toBe(true)
})

for (const take of [false, true]) test('inherited cuts close, failed personal rows keep retrying, peer caps still close, take=' + take, async () => {
  for (const why of ['cut_twice', 'stop_failure_gave_up', 'stop_failure:server_error']) {
    const r = await mainRig()
    if (!take) r.useLegacyCopy(true)
    const row = r.f.add(why, why === 'stop_failure_gave_up' ? 'call' : 'message'), did = r.enqueue(row, true)
    await until(() => r.offers.length > 0)
    await r.hook('UserPromptSubmit', { dids: [did] })
    r.journal.write('msg', did, 'bound', { cuts: 1, fails: 3, fail_released: true })
    if (why === 'cut_twice') {
      await r.hook('PreToolUse', { tool_name: 'Read' }); await r.hook('SessionEnd')
    } else await r.hook('StopFailure', { error: 'server_error' })
    expect(r.journal.get('msg', did)?.reason).toBe(why)
    if (why === 'stop_failure:server_error') {
      expect(r.journal.get('msg', did)?.state).toBe('queued')
      expect(r.journal.get('msg', did)?.fail_retry_at).toBeGreaterThan(Date.now())
    }
    expect(r.notices.filter(n => n === 'main-cut')).toHaveLength(take || why === 'stop_failure:server_error' ? 0 : 1)
    expect(r.f.calls.some(c => c.path.endsWith('/report'))).toBe(false)
  }
})

test('an inclusive timestamp shared by two pages does not route unchanged gated rows twice', async () => {
  const r = rig(), versions: string[] = []
  const rows = Array.from({ length: 102 }, (_, i) => r.f.add(String(i)))
  const at = new Date(r.f.now()).toISOString()
  for (const row of rows) row.updated_at = at
  await r.mode.probe()
  const first = (await r.mode.req('GET', r.mode.path + '?connector=' + encodeURIComponent(r.mode.connector)))!.json
  const peek = new ItemPeek(r.mode, () => new Map(), async row => {
    if (!versions.length) r.f.advance(100)
    versions.push(row.id)
  }, () => true)
  clean.push(() => { r.mode.stop(); peek.stop() })
  peek.reset()
  await until(() => r.f.calls.filter(c => c.query.has('changed_after') && c.query.has('cursor')).length >= 2)
  expect(r.f.calls.filter(c => c.query.has('changed_after')).slice(0, 2).map(c => c.query.get('changed_after')))
    .toEqual([first.changed_after, first.changed_after])
  expect(versions).toEqual(rows.map(row => row.id))
})

const replyBody = '第二段的交付結果。'
const replyText = '【回信】交付結果\n' + replyBody + '\n（sonn 回你寄的信；不用回）'
function takeMail(r: ReturnType<typeof rig>, delivery: 'mailbox' | 'delivered' = 'mailbox', text = replyText, ring = false) {
  r.client.cfg.mailbox = async (method, path) => (await r.client.request(method, path))!
  r.f.mail.set('201384', { body: replyBody, delivery })
  return r.f.add('chiron-reply', 'mail', { from: 'sonn', mail_id: '201384',
    payload: { text, line: 'mail', msg_id: 201384, reply_to_id: 201380, no_reply: true, ...(ring && { ring: true, wake: 'mail' }) } })
}
const openPath = '/api/mesh/mail/201384'

for (const example of ['stored reply', 'delivered', 'notification', 'ring', 'clipped body']) test('take mail on the main: ' + example, async () => {
  const r = await mainRig()
  const notification = example === 'notification' || example === 'ring'
  const row = takeMail(r, example === 'delivered' ? 'delivered' : 'mailbox',
    notification ? '你有 1 封信' : example === 'clipped body' ? replyBody.slice(0, -1) : replyText, example === 'ring')
  await r.bind(row)
  expect(r.offers.at(-1).params.content).toContain(row.payload.text)
  expect(r.f.calls.some(c => c.path === openPath)).toBe(false)
  await r.hook('Stop', { phase: 'final' })
  r.f.advance(REGISTRY_SETTLE_MS + 1); r.status('idle'); await r.sync()
  const attempts = r.f.calls.filter(c => c.path === openPath || c.path.endsWith('/report') && c.body.outcome === 'completed')
  const opened = example === 'stored reply'
  expect(attempts.map(c => c.method)).toEqual(opened ? ['GET', 'PUT'] : ['PUT'])
  if (opened) {
    expect(attempts[0]!.query.toString()).toBe('')
    expect(r.f.mail.get('201384')!.readBy).toBe('main')
  }
  expect(row.state).toBe(opened || example === 'delivered' ? 'completed' : 'waiting')
  if (opened) {
    for (let hour = 1; hour <= 2; hour++) {
      r.f.advance(3600_000)
      const page = await r.client.request('GET', r.mode.path + '?state=waiting&connector=' + r.mode.connector)
      expect(page!.json.items).toHaveLength(0)
    }
    expect(r.offers).toHaveLength(1)
  }
})

test('take mail: lane_open counts for ruling 53 with the receiving lane id', async () => {
  const r = rig(), row = takeMail(r)
  await r.mode.probe()
  const refs = [itemRef(row)]
  await r.receiver.receive(refs)
  r.receiver.bind(refs, 'adam.mail.2', 'lane-run', undefined, replyText)
  r.receiver.report(refs, 'completed')
  await r.sync()
  expect(r.f.calls.filter(c => c.path === openPath).map(c => c.query.toString())).toEqual(['by=lane&lane=adam.mail.2'])
  expect(r.f.mail.get('201384')!.readBy).toBe('adam.mail.2')
  expect(row.state).toBe('completed')
})

for (const restart of [false, true]) test('mailbox open 503: full delivery and open repeat when due, restart=' + restart, async () => {
  const r = await mainRig(), row = takeMail(r)
  r.f.refusals.set(openPath, [503])
  await r.bind(row)
  await r.hook('Stop', { phase: 'final' })
  r.f.advance(REGISTRY_SETTLE_MS + 1); r.status('idle'); await r.sync()
  expect(row.state).toBe('waiting')
  expect(r.logs.filter(l => l.includes('201384') && l.includes('503'))).toHaveLength(1)
  expect(r.outcomes(row.id)).toEqual(['in_session', 'completed'])
  const claims = restart ? new Claims(r.file, r.client, () => {}, () => {}, r.f.now) : r.claims
  r.client.watchItemReports(line => claims.replay(line), (...args) => claims.acknowledged(...args))
  const receiver = new ItemReceiver(r.mode, claims, () => {})
  const deliver = async () => {
    const refs = [itemRef(row)]
    if (claims.completed(row.id, row) || !(await receiver.receive(refs)).given.size) return
    receiver.bind(refs, 'main', 'retry', undefined, row.payload.text)
    receiver.report(refs, 'completed')
    await r.sync()
  }
  await deliver()
  expect(r.outcomes(row.id)).toHaveLength(2)
  r.f.advance(3600_000)
  if (restart) await deliver()
  else {
    await r.bind(row, 'retry')
    expect(r.offers.at(-1).params.content).toContain(replyBody)
    await r.hook('Stop', { phase: 'final', prompt_id: 'retry' })
    r.f.advance(REGISTRY_SETTLE_MS + 1); r.status('idle'); await r.sync()
    expect(r.offers).toHaveLength(2)
  }
  expect(r.outcomes(row.id)).toEqual(['in_session', 'completed', 'in_session', 'completed'])
  expect(r.f.calls.filter(c => c.path === openPath)).toHaveLength(2)
  expect(row.state).toBe('completed')
  claims.stop()
})

test('an unread mailbox completion returned to waiting survives restart and invalidates pre-86 cached mail', async () => {
  const r = rig(), mail = r.f.add('unread', 'mail')
  await r.mode.probe()
  await r.receiver.receive([itemRef(mail)])
  r.claims.report(mail.id, 'completed')
  r.client.cfg.fetch = (async (url, init) => {
    const reply = await fetch(url, init)
    if (!String(url).endsWith('/report')) return reply
    return Response.json({ data: { ...mail, state: 'waiting', not_before: new Date(r.f.now() + 3600000).toISOString() } })
  }) as typeof fetch
  await r.sync()
  expect(r.claims.completed(mail.id)).toBe(false)
  const ledger = JSON.parse(readFileSync(r.file, 'utf8'))
  expect(ledger.done).toEqual([])
  ledger.done.push({ item_id: mail.id, claim_id: 'old', at: r.f.now() })
  writeFileSync(r.file, JSON.stringify(ledger))
  const reopened = new Claims(r.file, r.client, () => {}, () => {}, r.f.now)
  expect(reopened.completed(mail.id, { ...mail, state: 'waiting' })).toBe(false)
  expect(JSON.parse(readFileSync(r.file, 'utf8')).done).toEqual([])
})

test('a fresh unquoted turn answers only its own Item, and a named background continuation can answer its carrier', async () => {
  const r = rig(), a = r.f.add('a'), b = r.f.add('b'), session = crypto.randomUUID()
  await r.mode.probe()
  const refs = [itemRef(a), itemRef(b)]
  await r.receiver.receive(refs)
  r.claims.bind(a.id, 'main', 'A', session)
  r.claims.report(a.id, 'background')
  r.claims.bind(b.id, 'main', 'B', session)
  r.claims.reply('B', 'conv', 'for-B', session)
  r.claims.reply('B', 'conv', 'no-session')
  r.claims.continueBackground([refs[0]!], session, 'A-task')
  r.claims.reply('A-task', 'conv', 'for-A', session)
  r.receiver.report(refs, 'completed')
  await r.sync()
  expect(a.response_message_ids).toEqual(['for-A'])
  expect(b.response_message_ids).toEqual(['for-B'])
})

test('distinct state directories on one host register distinct owners and a restart keeps the owner', async () => {
  const r = rig(), first = connectorId(r.dir, 'adam', 'mac-mini')
  const second = connectorId(join(r.dir, 'second'), 'adam', 'mac-mini')
  expect(first).not.toBe(second)
  expect(connectorId(r.dir, 'adam', 'mac-mini')).toBe(first)
  expect(connectorId(r.dir, 'm'.repeat(64), 'h'.repeat(32)).length).toBeLessThanOrEqual(80)
  expect((await deliveryMode(r.mode.req, r.mode.path, first)).take).toBe(true)
  expect((await deliveryMode(r.mode.req, r.mode.path, second)).mode).toBe('not_current_connector')
})

test('a known take member keeps pull timers off on 401 and 403, including its first probe after restart', async () => {
  const r = rig(), transitions: boolean[] = [], delays: number[] = [], errors: string[] = []
  const open = () => new TakeMode('adam', r.mode.req, () => { transitions.push(m.active) },
    (line, level) => { if (level === 'warn') errors.push(line) }, { stateDir: r.dir },
    (fn, ms) => { delays.push(ms); return setTimeout(fn, ms) })
  let m = open()
  await m.probe(); m.stop(); transitions.length = 0
  m = open()
  for (const status of [401, 403]) {
    r.f.mode(status); await m.probe()
    expect(m.active).toBe(true); expect(m.canReceive).toBe(false)
    expect(delays.at(-1)).toBe(60000)
    expect(errors.at(-1)).toContain('HTTP ' + status)
  }
  expect(transitions).not.toContain(false)
  r.f.mode(409); await m.probe(); expect(m.canReceive).toBe(false); expect(m.active).toBe(true)
  m.stop()
})

test('scheduler results refused by Core stay pending across a restart and log the refusal', async () => {
  const r = rig(), path = '/v1/calls/91/state'
  const body = scheduledResult('ok', '🦀'.repeat(4000), [{ step: 'Sign off', done: true }]).body!
  expect([...body.text]).toHaveLength(4000)
  expect(body.text.endsWith('- [x] Sign off')).toBe(true)
  r.f.scheduleCalls.set('91', { id: '91', run: '92', result: null })
  expect((await r.client.request('PUT', path, { result: { outcome: 'ok', steps: [] } })).status).toBe(400)
  r.client.recordCall({ event: 'scheduled', idem: 'result-92', call_id: '91', run_id: '92', body: { result: { outcome: 'Invalid' } } })
  await r.sync()
  const restarted = new OnsenClient(r.client.cfg)
  await restarted.syncNow(true)
  expect(restarted.pendingBytes()).toBeGreaterThan(0)
  expect(r.logs.filter(l => l.startsWith('[error]') && l.includes('92') && l.includes('400'))).toHaveLength(1)
  expect(r.f.scheduleCalls.get('91')!.result).toBeNull()
})

test('a schedule waits through 4xx and restart for its own result while another claim completes', async () => {
  const r = rig()
  await r.mode.probe()
  const schedule = r.f.add('scheduler-test', 'schedule', { call_id: 'missing', refs: [{ kind: 'run', value: '123' }] }), other = r.f.add('another', 'message')
  await r.receiver.receive([itemRef(schedule), itemRef(other)])
  for (const row of [schedule, other]) r.claims.bind(row.id, 'main', 'turn')
  await r.sync()
  const claim = schedule.claim!.id
  expect(r.claims.callsInTurn('main', 'previous-run')).toEqual([])
  expect(r.claims.callsInTurn('main', 'turn')).toEqual([{ item: schedule.id, call: 'missing', run: '123', scheduled: true }])
  const refusedFetch = r.client.cfg.fetch
  r.client.cfg.fetch = (async (url, init) => String(url).endsWith('/missing/state') ? Response.json({ error: { message: 'invalid result' } }, { status: 400 }) : fetch(url, init)) as typeof fetch
  r.client.recordCall({ claim: { item_id: schedule.id, claim_id: claim }, call_id: 'missing', run_id: '123', event: 'run', idem: 'result-123', body: { result: { outcome: 'ok' } } })
  for (const row of [schedule, other]) r.claims.report(row.id, 'completed')
  await r.sync()
  expect(other.state).toBe('completed')
  expect(r.outcomes(schedule.id)).toEqual(['in_session'])
  expect(r.client.hasItemReports()).toBe(false)
  expect(r.logs.filter(l => l.includes('[error]') && l.includes('123') && l.includes('400'))).toHaveLength(1)
  r.client.cfg.fetch = refusedFetch
  r.f.scheduleCalls.set('missing', { id: 'missing', run: '123', result: null })
  // Core saves the result, but the connector never receives its 2xx.
  const disconnected = new OnsenClient({ ...r.client.cfg, fetch: (async (url, init) => {
    const response = await fetch(url, init)
    if (String(url).endsWith('/missing/state') && response.ok) {
      await response.body?.cancel()
      throw new Error('lost result response')
    }
    return response
  }) as typeof fetch })
  await disconnected.syncNow(true)
  expect(r.f.scheduleCalls.get('missing')!.result).toEqual({ outcome: 'ok' })
  expect(r.outcomes(schedule.id)).toEqual(['in_session'])
  expect(disconnected.pendingBytes()).toBeGreaterThan(0)
  const client = new OnsenClient(r.client.cfg)
  client.watchItemReports(line => r.claims.replay(line), (...args) => r.claims.acknowledged(...args))
  await client.syncNow(true)
  const attempts = r.f.calls.filter(c => c.path === '/v1/calls/missing/state').slice(-2)
  expect(attempts.map(c => [c.key, c.body])).toEqual(Array(2).fill(['result-123', { result: { outcome: 'ok' } }]))
  expect(r.outcomes(schedule.id)).toEqual(['in_session', 'completed'])
  expect(client.pendingBytes()).toBe(0)
})

test('cut retake: Stop during the take is visible even after the old claim is replaced', async () => {
  const r = rig()
  await r.mode.probe()
  const row = r.f.add('cut-during-stop', 'alert')
  const original = itemRef(row)
  await r.receiver.receive([original])
  r.receiver.bind([original], 'adam.reflex.1', 'adam.reflex.1.r1')
  await r.sync()
  r.f.advance(46_000)
  const prior = r.claims.cutBinding(row.id)!
  expect(prior.ended).toBe(false)
  const request = r.mode.req
  const intercept = spyOn(r.mode, 'req').mockImplementation(async (...args) => {
    const reply = await request(...args)
    if (args[1].endsWith('/take')) r.receiver.report([original], 'completed')
    return reply
  })
  try { await r.receiver.receive([itemRef(row)], false, 'retake') }
  finally { intercept.mockRestore() }
  expect(prior.ended).toBe(true)
  const claim = row.claim!.id
  r.claims.finishRetake(row.id)
  await r.sync()
  expect(r.f.history.at(-1)?.body).toMatchObject({ outcome: 'completed', claim_id: claim })
})

test('cut retake: a settled Item retains its response IDs across a restart', async () => {
  const r = rig()
  await r.mode.probe()
  const row = r.f.add('settled')
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, 'main', 'original')
  r.claims.reply('original', 'conv', '321', 'main')
  r.claims.report(row.id, 'completed')
  await r.sync()
  expect(row.response_message_ids).toEqual(['321'])
  Object.assign(row, { state: 'waiting', reason: 'cut', response_message_ids: [] })
  r.f.change(row, 'lease_expired')
  const restored = new Claims(r.file, r.client, () => {}, () => {}, r.f.now)
  r.client.watchItemReports(l => restored.replay(l), (...args) => restored.acknowledged(...args))
  const receiver = new ItemReceiver(r.mode, restored, () => {})
  expect(restored.completed(row.id, row)).toBe(true)
  const ref = itemRef(row)
  await receiver.receive([ref])
  receiver.report([ref], 'completed')
  await r.sync()
  expect(r.outcomes(row.id)).toEqual(['in_session', 'completed', 'completed'])
  expect(row.response_message_ids).toEqual(['321'])
  restored.stop()
})

test('a second claim waits for the first claim’s peer Call result across a restart', async () => {
  const r = rig(), call = '217', result = { outcome: 'ok', body: { format: 'markdown' as const, text: 'peer receipt from A' } }
  await r.mode.probe()
  const row = r.f.add('peer-retaken', 'call', { call_id: call })
  r.f.scheduleCalls.set(call, { id: call, run: '', result: null })
  r.f.resultStatuses.set(call, [503, 503])
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, 'main', 'turn-A')
  expect(r.claims.recordTurnResult(row.id, 'main', 'turn-A', result)).toBe(true)
  r.claims.report(row.id, 'completed')
  await r.sync()
  r.f.advance(46_000)
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, 'main', 'turn-B')
  r.claims.report(row.id, 'completed')
  await new OnsenClient(r.client.cfg).syncNow(true)
  expect(r.outcomes(row.id)).toEqual(['in_session', 'in_session'])
  expect(r.f.scheduleCalls.get(call)?.result).toBeNull()
  await new OnsenClient(r.client.cfg).syncNow(true)
  expect(r.f.scheduleCalls.get(call)?.result).toEqual(result)
  expect(row.state).toBe('completed')
  const beforeReport = r.f.calls.slice(0, r.f.calls.findIndex(c => c.path.endsWith('/report') && c.body.outcome === 'completed'))
  expect(beforeReport.filter(c => c.path === '/v1/calls/' + call + '/state')).toHaveLength(3)
})

test.each(['actual summary', 'verbatim missing-receipt sentence'])('a retaken schedule uses the actual receipt from the previous claim (%s)', async content => {
  const r = rig(), call = '218', run = '823'
  const result = content === 'actual summary' ? { outcome: 'ok', body: { format: 'markdown' as const, text: 'verified by A' } }
    : { body: { format: 'markdown' as const, text: '排程 run 823 正常結束，沒有回執。' } }
  await r.mode.probe()
  const row = r.f.add('schedule-retaken', 'schedule', { call_id: call, refs: [{ kind: 'run', value: run }] })
  r.f.scheduleCalls.set(call, { id: call, run, result: null })
  r.f.resultStatuses.set(call, [503, 503])
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, 'main', 'A')
  expect(r.claims.recordTurnResult(row.id, 'main', 'A', result)).toBe(true)
  r.claims.report(row.id, 'completed')
  await r.sync()
  r.f.advance(46_000)
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, 'main', 'B')
  r.claims.report(row.id, 'completed')
  await r.sync()
  expect(row.state).toBe('claimed')
  await new OnsenClient(r.client.cfg).syncNow(true)
  expect(row.state).toBe('completed')
  const puts = r.f.calls.filter(c => c.path === '/v1/calls/' + call + '/state')
  expect(puts.map(c => c.body.result)).toEqual([result, result, result])
  expect(puts.every(c => c.key === 'call:' + call + ':result')).toBe(true)
  expect(row.events?.at(-1)?.note).toBeNull()
})

test('an owed schedule keeps its claim until its main files the receipt after restart', async () => {
  const r = rig(), call = '219', run = '824', session = crypto.randomUUID()
  await r.mode.probe()
  const row = r.f.add('late-receipt', 'schedule', { call_id: call, refs: [{ kind: 'run', value: run }] })
  r.f.scheduleCalls.set(call, { id: call, run, result: null })
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, 'main', 'ended-turn', session)
  r.claims.report(row.id, 'completed')
  await r.sync()
  const puts = () => r.f.calls.filter(c => c.path === '/v1/calls/' + call + '/state')
  expect(r.outcomes(row.id)).toEqual(['in_session', 'owed'])
  expect(row.state).toBe('claimed')
  expect(r.f.scheduleCalls.get(call)!.result).toBeNull()
  expect(puts()).toHaveLength(0)
  expect(r.client.pendingBytes()).toBe(0)

  const real = { outcome: 'ok', body: { format: 'markdown' as const, text: 'actual late receipt' } }
  const restart = new OnsenClient(r.client.cfg)
  const claims = new Claims(r.file, restart, () => {}, () => {}, r.f.now)
  restart.watchItemReports(l => claims.replay(l), (...args) => claims.acknowledged(...args))
  claims.cutUnfinished()
  expect(claims.renewable(false)).toEqual([row.id])
  expect((await claims.recordMainReceipt('later', run, call, real)).call).toBe(call)
  const restored = new OnsenClient(r.client.cfg)
  restored.watchItemReports(l => claims.replay(l), (...args) => claims.acknowledged(...args))
  await restored.syncNow(true)
  await restored.syncNow(true)
  expect(puts().map(c => [c.key, c.body.result])).toEqual([['call:' + call + ':result', real]])
  expect(r.f.scheduleCalls.get(call)!.result).toEqual(real)
  expect(restored.pendingBytes()).toBe(0)
  expect(r.outcomes(row.id)).toEqual(['in_session', 'owed', 'completed'])
  expect(claims.held()).toEqual([])
  claims.stop(); restart.stop(); restored.stop()
})

test('main receipt(run_id) reads a lane-only result before upload, while running and after completion', async () => {
  const r = rig(), run = '7768', call = '2308', lane = 'adam.reflex.159'
  await r.mode.probe()
  const row = r.f.add('lane-only', 'schedule', { call_id: call, refs: [{ kind: 'run', value: run }] })
  r.f.scheduleCalls.set(call, { id: call, run, result: null })
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, lane, 'first')
  await r.sync()
  const result = scheduledResult('ok', 'original report')
  expect(r.claims.recordTurnResult(row.id, lane, 'first', result)).toBe(true)
  async function check() {
    const before = readFileSync(r.file, 'utf8'), requests = r.f.calls.length
    const answer = await r.claims.recordMainReceipt('other', run, '', { outcome: 'failed' })
    expect(answer.existingReceipt).toContain(JSON.stringify(result))
    expect(answer.call).toBe(call)
    await expect(r.claims.recordMainReceipt('other', run, '999', result)).rejects.toThrow('不能對應')
    expect(readFileSync(r.file, 'utf8')).toBe(before)
    expect(r.f.calls.slice(requests).every(c => c.method === 'GET')).toBe(true)
  }
  await check()
  await r.sync()
  expect(row.state).toBe('claimed')
  await check()
  r.claims.report(row.id, 'completed')
  await r.sync()
  expect(row.state).toBe('completed')
  await check()
  await r.sync()
  expect(r.outcomes(row.id)).toEqual(['in_session', 'completed'])
  expect(r.f.calls.filter(c => c.path.endsWith('/' + call + '/state')).map(c => c.body)).toEqual([{ result }])
})

test('main receipt ownership survives the lane handoff, the claim acknowledgement and a ledger reopen', async () => {
  const r = rig(), run = '7768', call = '2308', lane = 'adam.reflex.159'
  await r.mode.probe()
  const row = r.f.add('handoff', 'schedule', { call_id: call, refs: [{ kind: 'run', value: run }] })
  r.f.scheduleCalls.set(call, { id: call, run, result: null })
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, lane, 'lane-run')
  const result = { outcome: 'ok' }
  await expect(r.claims.recordMainReceipt('unrelated', run, call, result)).rejects.toThrow('不能對應')
  r.claims.report(row.id, 'reassigned')
  expect(r.claims.recordTurnResult(row.id, lane, 'lane-run', result)).toBe(false)
  await r.sync()
  expect(row.state).toBe('waiting')
  const restored = new Claims(r.file, r.client, () => {}, () => {}, r.f.now)
  expect(restored.held()).toEqual([])
  const attempts = await Promise.all([
    restored.recordMainReceipt('next', run, '', result), restored.recordMainReceipt('next', '', call, result),
  ])
  expect(attempts.filter(a => a.existingReceipt)).toHaveLength(1)
  await r.sync()
  expect(r.f.calls.filter(c => c.path === '/v1/calls/2308/state').map(c => c.body)).toEqual([{ result }])
  expect(r.outcomes(row.id)).toEqual(['in_session', 'reassigned'])
  restored.stop()
})

test('only the owning lane can receipt a stopped schedule in a later run, without closing its current schedule', async () => {
  const r = rig(), lane = 'adam.reflex.159'
  await r.mode.probe()
  const rows = ['2396', '2397'].map((call, i) => {
    const run = String(7796 + i)
    r.f.scheduleCalls.set(call, { id: call, run, result: null })
    return r.f.add('lane-' + call, 'schedule', { call_id: call, refs: [{ kind: 'run', value: run }] })
  })
  await r.receiver.receive(rows.map(itemRef))
  r.claims.bind(rows[0]!.id, lane, 'first')
  r.claims.report(rows[0]!.id, 'owed') // Stop check, followed by the actual exit.
  r.claims.report(rows[0]!.id, 'completed')
  r.claims.bind(rows[1]!.id, lane, 'second')
  await r.sync()
  const claims = new Claims(r.file, r.client, () => {}, () => {}, r.f.now)
  r.client.watchItemReports(l => claims.replay(l), (...args) => claims.acknowledged(...args))
  const result = { outcome: 'ok' }
  await expect(claims.laneReceiptTarget('adam.reflex.160', 'second', '7796', '')).rejects.toThrow('不能對應')
  expect(claims.recordTurnResult(rows[0]!.id, 'adam.reflex.160', 'second', result)).toBe(false)
  r.f.callLookups.set('2397', { status: 503 })
  expect((await claims.laneReceiptTarget(lane, 'second', '', '')).call).toBe('2397')
  const target = await claims.laneReceiptTarget(lane, 'second', '', '2396')
  expect(target).toMatchObject({ run: '7796', previousTurn: true })
  expect(claims.recordTurnResult(target.item, lane, 'second', result)).toBe(true)
  await r.sync()
  expect(r.outcomes(target.item)).toEqual(['in_session', 'owed', 'completed'])
  expect(r.f.scheduleCalls.get('2396')!.result).toEqual(result)
  expect(r.f.scheduleCalls.get('2397')!.result).toBeNull()
  expect(r.outcomes(rows[1]!.id)).toEqual(['in_session'])
  await expect(claims.laneReceiptTarget(lane, 'third', '7796', '')).rejects.toThrow('這一則回執沒有交出去：Call 2396 已經是 completed，不能再改。')
  claims.stop()
})

test('only an alert with its own Call owes a receipt; a peer reply, an alert notice and an ordinary Item finish at Stop', async () => {
  const r = rig(), call = '2308', sid = crypto.randomUUID()
  await r.mode.probe()
  const alert = r.f.add('alarm', 'alert', { call_id: call })
  r.f.scheduleCalls.set(call, { id: call, run: '', result: null })
  const notice = r.f.add('notice', 'alert'), plain = r.f.add('plain', 'message')
  const peer = r.f.add('peer', 'call', { from: 'eve', call_id: '81', payload: { conversation_id: 'conv' } })
  const rows = [alert, notice, plain, peer]
  await r.receiver.receive(rows.map(itemRef))
  for (const row of rows) r.claims.bind(row.id, 'main', 'first', sid)
  r.claims.reply('first', 'conv', '321', sid)
  r.claims.finalStop(sid, 'first')
  r.claims.statusRecord(sid, 'idle', () => 0, 0)
  await r.sync()
  expect(rows.map(row => r.outcomes(row.id))).toEqual([['in_session', 'owed'], ...[notice, plain, peer].map(() => ['in_session', 'completed'])])
  expect(peer.response_message_ids).toEqual(['321'])
  expect(r.claims.held()).toEqual([alert.id])
  await r.claims.recordMainReceipt('later', '', call, { outcome: 'ok' })
  await r.sync()
  expect(r.outcomes(alert.id)).toEqual(['in_session', 'owed', 'completed'])
  expect(r.f.scheduleCalls.get(call)!.result).toEqual({ outcome: 'ok' })
})

test('a crash between recording a late receipt and spooling completion still sends its result first', async () => {
  const r = rig(), call = '2308', run = '7768'
  await r.mode.probe()
  const row = r.f.add('crash', 'schedule', { call_id: call, refs: [{ kind: 'run', value: run }] })
  r.f.scheduleCalls.set(call, { id: call, run, result: null })
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, 'main', 'old')
  r.claims.report(row.id, 'completed')
  await r.sync()
  const claim = row.claim!.id
  r.client.recordCall({ claim: { item_id: row.id, claim_id: claim }, event: row.id, idem: 'call:2308:result', call_id: call, run_id: run, body: { result: { outcome: 'ok' } } })
  const client = new OnsenClient(r.client.cfg), claims = new Claims(r.file, client, () => {}, () => {}, r.f.now)
  client.watchItemReports(l => claims.replay(l), (...args) => claims.acknowledged(...args))
  claims.cutUnfinished()
  await client.syncNow(true)
  const writes = r.f.calls.filter(c => c.path === '/v1/calls/2308/state' || c.path === '/v1/items/crash/report')
  expect(writes.map(c => c.body.outcome ?? c.body.result.outcome)).toEqual(['in_session', 'owed', 'ok', 'completed'])
  expect(claims.held()).toBeEmpty()
  claims.stop(); client.stop()
})

test('a pre-upgrade empty completion already in the FIFO sends owed and retains the same claim on restart', async () => {
  const r = rig(), call = '2396', run = '7796'
  await r.mode.probe()
  const row = r.f.add('old-fifo', 'schedule', { call_id: call, refs: [{ kind: 'run', value: run }] })
  r.f.scheduleCalls.set(call, { id: call, run, result: null })
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, 'main', 'old', crypto.randomUUID())
  await r.sync()
  const claim = row.claim!.id, ids = { call_id: call, run_id: run }
  r.client.recordItemReport({ item_id: row.id, resultFor: ids, body: { claim_id: claim, outcome: 'completed', session_id: 'main', at: new Date(r.f.now()).toISOString() } })
  writeFileSync(join(r.dir, 'scheduled-results.json'), JSON.stringify({ [JSON.stringify([row.id, claim])]: { noReceipt: { item_id: row.id, resultFor: ids } } }))
  const client = new OnsenClient(r.client.cfg), claims = new Claims(r.file, client, () => {}, () => {}, r.f.now)
  client.watchItemReports(l => claims.replay(l), (...args) => claims.acknowledged(...args))
  claims.cutUnfinished()
  await client.syncNow(true)
  expect(r.outcomes(row.id)).toEqual(['in_session', 'owed'])
  expect(claims.renewable(false)).toEqual([row.id])
  await claims.recordMainReceipt('next', run, '', { outcome: 'ok' })
  await client.syncNow(true)
  expect(r.outcomes(row.id)).toEqual(['in_session', 'owed', 'completed'])
  expect(r.f.history.filter(h => h.item_id === row.id).every(h => h.body.claim_id === claim)).toBe(true)
  expect(r.f.scheduleCalls.get(call)!.result).toEqual({ outcome: 'ok' })
  claims.stop(); client.stop()
})

test('unnumbered main receipts prefer this turn and require a number when two Calls qualify', async () => {
  const r = rig()
  await r.mode.probe()
  const rows = ['1', '2', '3'].map(call => {
    const run = '80' + call
    r.f.scheduleCalls.set(call, { id: call, run, result: null })
    return r.f.add('schedule-' + run, 'schedule', { call_id: call, refs: [{ kind: 'run', value: run }] })
  })
  await r.receiver.receive(rows.map(row => itemRef(row)))
  rows.forEach((row, i) => r.claims.bind(row.id, 'main', i ? 'two' : 'one'))
  const submit = (turn: string, run = '', call = '') => r.claims.recordMainReceipt(turn, run, call, { outcome: 'ok' })
  await expect(submit('two')).rejects.toThrow('請寫明 run 或 Call 編號；你手上的是 run 802 / Call 2、run 803 / Call 3')
  await expect(submit('two', '802', '3')).rejects.toThrow('不能對應')
  expect((await submit('one')).call).toBe('1')
  expect((await submit('later', '', '2')).run).toBe('802')
  r.f.callLookups.set('3', { status: 503 })
  await expect(submit('two', '803')).rejects.toThrow('無法確認 Call 3')
  r.f.callLookups.set('3', { status: 200, state: 'cancelled' })
  await expect(submit('later', '803')).rejects.toThrow('這一則回執沒有交出去：Call 3 已經是 cancelled，不能再改。')
  await r.sync()
  expect(r.f.calls.filter(c => c.path.endsWith('/state')).map(c => c.path).sort()).toEqual(['/v1/calls/1/state', '/v1/calls/2/state'])
})

test('an upgrade recovers a previous main’s missing receipt by Call number after the Item claim was retired', async () => {
  const r = rig(), call = '219', run = '824'
  await r.mode.probe()
  const row = r.f.add('old-main-schedule', 'schedule', { call_id: call, refs: [{ kind: 'run', value: run }] })
  r.f.scheduleCalls.set(call, { id: call, run, result: null })
  await r.receiver.receive([itemRef(row)])
  const session = crypto.randomUUID()
  r.claims.bind(row.id, 'main', 'original-turn', session)
  await r.sync()
  // Snapshot from an older daemon: the Item is retired but Core still has an open Call.
  const key = JSON.stringify([row.id, row.claim!.id])
  writeFileSync(join(r.dir, 'scheduled-results.json'), JSON.stringify({ [key]: { noReceipt: { item_id: row.id, resultFor: { call_id: call, run_id: run }, mainSession: session } } }))
  const old = JSON.parse(readFileSync(r.file, 'utf8'))
  delete old.mainCalls
  delete old.claims[row.id]
  writeFileSync(r.file, JSON.stringify(old))
  row.state = 'completed'
  r.f.callLookups.set(call, { status: 200, state: 'running' })
  const client = new OnsenClient(r.client.cfg), claims = new Claims(r.file, client, () => {}, () => {}, r.f.now)
  clean.push(() => { claims.stop(); client.stop() })
  expect((await claims.recordMainReceipt('background-result', '', call, { outcome: 'ok' })).run).toBe(run)
  await client.syncNow(true)
  expect(r.f.scheduleCalls.get(call)?.result).toEqual({ outcome: 'ok' })
})

test.each(['completed', 'failed', 'expired', 'cancelled'])('a retired Call reports its Onsen state %s when named by run or Call', async state => {
  const r = rig(), call = '2308', run = '7768'
  r.f.scheduleCalls.set(call, { id: call, run, result: null })
  r.f.callLookups.set(call, { status: 200, state })
  for (const [byRun, byCall] of [[run, ''], ['', call]] as const) {
    await expect(r.claims.recordMainReceipt('other-turn', byRun, byCall, { outcome: 'ok' }))
      .rejects.toThrow(`這一則回執沒有交出去：Call 2308 已經是 ${state}，不能再改。`)
  }
  expect(r.f.calls.some(c => c.method === 'PUT')).toBe(false)
})

test('a receipt arriving before the queued completion is sent gets the first PUT', async () => {
  const r = rig(), run = '825', call = '220', session = crypto.randomUUID()
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  await r.mode.probe()
  const row = r.f.add('queued-completion', 'schedule', { call_id: call, refs: [{ kind: 'run', value: run }] })
  r.f.scheduleCalls.set(call, { id: call, run, result: null })
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, 'main', 'ended', session)
  r.claims.report(row.id, 'completed')
  r.client.cfg.fetch = (async (url, init) => {
    if (String(url).endsWith('/report') && JSON.parse(String(init?.body)).outcome === 'in_session') {
      started.resolve()
      await finish.promise
    }
    return fetch(url, init)
  }) as typeof fetch
  const first = r.sync()
  await started.promise
  const real = { outcome: 'ok', body: { format: 'markdown' as const, text: 'late before report' } }
  try {
    expect((await r.claims.recordMainReceipt('late', run, call, real)).call).toBe(call)
    await r.sync() // the receipt leaves the ledger while the FIFO is still sending in_session
    expect(r.f.scheduleCalls.get(call)!.result).toEqual(real)
    expect(row.state).toBe('claimed')
  } finally { finish.resolve() }
  await first
  await r.sync()
  expect(r.f.scheduleCalls.get(call)!.result).toEqual(real)
  expect(row.state).toBe('completed')
  expect(row.events?.at(-1)?.note).toBeNull()
  const writes = r.f.calls.filter(c => c.path.endsWith('/' + call + '/state') || c.body?.outcome === 'completed')
  expect(writes.map(c => c.body?.result?.outcome ?? c.body?.outcome)).toEqual(['ok', 'completed'])
})

test('a schedule missing both identifiers stays owed without fabricating a result', async () => {
  const r = rig()
  await r.mode.probe()
  const row = r.f.add('no-run', 'schedule')
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, 'main', 'turn')
  r.claims.report(row.id, 'completed', { note: 'Checked the queue' })
  await r.sync()
  expect(row.state).toBe('claimed')
  expect(r.outcomes(row.id)).toEqual(['in_session', 'owed'])
  expect(r.f.calls.some(c => c.path.startsWith('/v1/calls'))).toBe(false)
  expect(r.client.pendingBytes()).toBe(0)
})

test.each(['flag', 'suffix', 'original key', 'genuine'])('restore a previous schedule ledger (%s)', async kind => {
  const r = rig(), run = '826', call = '221', session = crypto.randomUUID()
  await r.mode.probe()
  const row = r.f.add('upgrade', 'schedule', { call_id: call, refs: [{ kind: 'run', value: run }] })
  r.f.scheduleCalls.set(call, { id: call, run, result: null })
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, 'main', 'turn', session)
  await r.sync()
  const claim = { item_id: row.id, claim_id: row.claim!.id }
  const result = { body: { format: 'markdown', text: '排程 run 826 正常結束，沒有回執。' } }
  const idem = 'call:run:826:result' + (kind === 'flag' || kind === 'suffix' ? ':missing' : '')
  const receipt = { event: row.id, claim, run_id: run, call_id: call, idem, body: { result },
    ...(kind === 'flag' || kind === 'genuine' ? { missingReceipt: kind === 'flag' } : {}) }
  const completion = { item_id: row.id, waitForResult: true, body: { claim_id: claim.claim_id, outcome: 'completed', at: new Date().toISOString() } }
  writeFileSync(join(r.dir, 'scheduled-results.json'), JSON.stringify({ [JSON.stringify([row.id, claim.claim_id])]: { receipt, completion } }))

  const restored = new OnsenClient(r.client.cfg)
  await restored.syncNow(true)
  expect(r.outcomes(row.id)).toEqual(['in_session', kind === 'genuine' ? 'completed' : 'owed'])
  expect(row.events?.at(-1)?.note).toBeNull()
  expect(r.f.calls.filter(c => c.path.endsWith('/' + call + '/state')).map(c => c.body.result)).toEqual(kind === 'genuine' ? [result] : [])
  expect(r.f.scheduleCalls.get(call)!.result).toEqual(kind === 'genuine' ? result : null)
  expect(restored.pendingBytes()).toBe(0)
})

test('an upgraded late-main binding accepts one real receipt when Core already holds the old result', async () => {
  const r = rig(), run = '827', call = '222', session = crypto.randomUUID()
  await r.mode.probe()
  const result = { body: { format: 'markdown' as const, text: '排程 run 827 正常結束，沒有回執。' } }
  r.f.scheduleCalls.set(call, { id: call, run, result })
  const claim = { item_id: 'already-completed', claim_id: 'old-claim' }
  const idem = 'call:run:827:result', file = join(r.dir, 'scheduled-results.json')
  const receipt = { event: claim.item_id, claim, run_id: run, call_id: call, idem: idem + ':missing',
    missingForMain: session, missingReceipt: true, body: { result } }
  writeFileSync(file, JSON.stringify({ [JSON.stringify([claim.item_id, claim.claim_id])]: { receipt, putStatus: 200, awaitingLateReceipt: true } }))
  const restored = new OnsenClient(r.client.cfg)
  const actual = { outcome: 'ok' }
  expect(restored.pendingBytes()).toBe(0)
  expect(restored.recordLateMainResult(run, session, actual)).toBe(true)
  await restored.syncNow(true)
  await new OnsenClient(r.client.cfg).syncNow(true)
  const puts = () => r.f.calls.filter(c => c.path.endsWith('/' + call + '/state')).map(c => c.body.result)
  expect(puts()).toEqual([actual])
  expect(r.f.scheduleCalls.get(call)!.result).toEqual(result)
  expect(restored.pendingBytes()).toBe(0)

  // The old correcting daemon had already observed a direct 200 before persisting this retry.
  writeFileSync(file, JSON.stringify({ ['fifo:' + idem]: { correctionRefused: true,
    receipt: { event: claim.item_id, run_id: run, call_id: call, idem, body: { result: actual } } } }))
  const priorCorrection = new OnsenClient(r.client.cfg)
  await priorCorrection.syncNow(true)
  expect(puts()).toEqual([actual])
  expect(priorCorrection.pendingBytes()).toBe(0)
})

type ResultRoute = 'call' | 'schedule' | 'claim'
async function pendingResult(route: ResultRoute, lookup = false) {
  const r = rig(), id = '321', run = '882', idem = 'result-' + route
  let row: InboxItem | undefined
  await r.mode.probe()
  if (route === 'claim') {
    row = r.f.add('scheduled-item', 'schedule', { call_id: id, refs: [{ kind: 'run', value: run }] })
    await r.receiver.receive([itemRef(row)])
    r.claims.bind(row.id, 'main', 'turn')
  }
  r.f.scheduleCalls.set(id, { id, run, result: null })
  const result = { outcome: 'ok' }
  if (route === 'call') r.client.recordCall({ call_id: id, kind: 'peer_call', event: 'event', idem,
    body: { state: 'completed', session_id: 'main', at: new Date().toISOString(), result } })
  else r.client.recordCall({ call_id: lookup ? null : id, run_id: run, event: 'event', idem, body: { result },
    ...(row && { claim: { item_id: row.id, claim_id: row.claim!.id } }) })
  if (row) r.claims.report(row.id, 'completed')
  return { ...r, id, row, idem }
}

test.each([403, 409, 422])('five direct HTTP %i refusals archive a filed result, release the lease and notify once', async status => {
  const r = await pendingResult('claim'), row = r.row!
  const notices: string[] = []
  r.f.resultStatuses.set(r.id, [401, 408, 425, 429, 503, status, status, status, status, status])
  for (let i = 0; i < 9; i++) await r.sync()
  expect(r.claims.renewable(false)).toEqual([row.id])
  expect(row.state).toBe('claimed')
  expect(existsSync(r.client.rejected)).toBe(false)
  const restored = new OnsenClient(r.client.cfg)
  restored.onResultRefused = () => false // main offline
  const claims = new Claims(r.file, restored, () => {}, () => {}, r.f.now)
  clean.push(() => { claims.stop(); restored.stop() })
  restored.watchItemReports(l => claims.replay(l), (...args) => claims.acknowledged(...args))
  claims.cutUnfinished()
  await restored.syncNow(true)
  expect(r.outcomes(row.id)).toEqual(['in_session', 'completed'])
  expect(claims.renewable(true)).toBeEmpty()
  expect(row.state).toBe('completed')
  expect(restored.skipped.last?.status).toBe(status)
  const archive = JSON.parse(readFileSync(restored.rejected, 'utf8'))
  expect(archive.why).toContain('HTTP ' + status)
  expect(archive.line.r.idem).toBe(r.idem)
  for (let i = 0; i < 2; i++) {
    const client = new OnsenClient(r.client.cfg)
    client.onResultRefused = (key, text) => { notices.push(key + ' ' + text); return true }
    await client.syncNow(true)
    expect(client.pendingBytes()).toBe(0)
  }
  expect(notices).toHaveLength(1)
  expect(notices[0]).toContain('run 882')
  expect(notices[0]).toContain('HTTP ' + status)
  expect(r.f.calls.filter(c => c.path.endsWith('/' + r.id + '/state'))).toHaveLength(10)
})

test.each([202, 204, 206])('a bound receipt survives Item lookup HTTP %i and restart until its own Call is confirmed', async status => {
    const r = await pendingResult('claim', true)
    let lookups = 0
    r.client.cfg.fetch = (async (url, init) => {
      if (String(url).endsWith('/items/scheduled-item') && ++lookups <= 2)
        return new Response(status === 204 ? null : JSON.stringify({ items: [{ id: r.id }] }), { status })
      return fetch(url, init)
    }) as typeof fetch
    const puts = () => r.f.calls.filter(c => c.path.endsWith('/' + r.id + '/state'))
    await r.sync()
    const restored = new OnsenClient(r.client.cfg)
    await restored.syncNow(true)
    await restored.syncNow()
    expect([lookups, puts().length, restored.stats.calls_put]).toEqual([2, 0, 0])
    expect(restored.pendingBytes()).toBeGreaterThan(0)
    expect(existsSync(restored.rejected)).toBe(false)
    if (r.row) expect(r.outcomes(r.row.id)).toEqual(['in_session'])
    await restored.syncNow(true)
    expect(puts().map(c => c.key)).toEqual([r.idem])
    expect(restored.pendingBytes()).toBe(0)
    if (r.row) expect(r.outcomes(r.row.id)).toEqual(['in_session', 'completed'])
})

test.each(['call', 'schedule', 'claim'] as const)('a %s result PUT returning 303 retries the original path without following its Location', async route => {
  const r = await pendingResult(route), attempts: string[] = [], bodies: string[] = [], redirected: string[] = []
  const endpoint = '/v1/calls/' + r.id + '/state'
  const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const path = new URL(req.url).pathname
    if (req.method !== 'PUT' || path !== endpoint) {
      redirected.push(req.method + ' ' + path)
      return new Response(null, { status: 404 })
    }
    attempts.push(req.headers.get('Idempotency-Key')!)
    bodies.push(await req.text())
    if (attempts.length <= 2) return new Response(null, { status: 303, headers: { Location: '/gone' } })
    return Response.json({ data: { state: 'completed' } })
  } })
  clean.push(() => { proxy.stop(true) })
  r.client.cfg.fetch = ((url, init) => String(url).endsWith(endpoint)
    ? fetch(new URL(endpoint, proxy.url), init) : fetch(url, init)) as typeof fetch
  await r.sync()
  const restored = new OnsenClient(r.client.cfg)
  await restored.syncNow(true)
  expect(redirected).toEqual([])
  expect(restored.pendingBytes()).toBeGreaterThan(0)
  expect(existsSync(restored.rejected)).toBe(false)
  if (r.row) expect(r.outcomes(r.row.id)).toEqual(['in_session'])
  await restored.syncNow(true)
  expect(attempts).toEqual([r.idem, r.idem, r.idem])
  expect(new Set(bodies).size).toBe(1)
  expect(JSON.parse(bodies[0]!).result.outcome).toBe('ok')
  expect(restored.pendingBytes()).toBe(0)
  if (r.row) expect(r.outcomes(r.row.id)).toEqual(['in_session', 'completed'])
})

test.each([202, 204, 206, 307, 403, 429, 503, 0])('a direct result PUT retries HTTP %i or disconnect with the same key and body', async status => {
  const r = await pendingResult('schedule'), attempts: Array<[string | null, unknown]> = []
  r.client.cfg.fetch = (async (url, init) => {
    attempts.push([new Headers(init?.headers).get('Idempotency-Key'), init?.body])
    if (attempts.length === 1) {
      if (status === 0) throw Error('disconnected')
      return new Response(null, { status })
    }
    return fetch(url, init)
  }) as typeof fetch
  await r.sync()
  await r.client.syncNow()
  expect(attempts).toHaveLength(1)
  expect(r.client.pendingBytes()).toBeGreaterThan(0)
  expect(r.client.stats.calls_put).toBe(0)
  expect(existsSync(r.client.rejected)).toBe(false)
  await r.sync()
  expect(attempts).toEqual([attempts[0]!, attempts[0]!])
  expect(r.client.stats.calls_put).toBe(1)
  expect(r.client.pendingBytes()).toBe(0)
})

for (const [outcome, exit] of [
  ['ok', 'cut'], ['nothing_to_do', 'error'], ['failed', 'cut'], ['ok', 'reassigned'], ['ok', 'usage_limit'],
] as const) test(`a spooled lane receipt (${outcome}) keeps its lease through ${exit} and restart`, async () => {
  const r = rig(), call = '19123', run = '10008', lane = 'adam.reflex.31'
  await r.mode.probe()
  const row = r.f.add('54503', 'schedule', { call_id: call, refs: [{ kind: 'run', value: run }] })
  r.f.scheduleCalls.set(call, { id: call, run, result: null })
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, lane, 'first')
  const other = r.f.add('unrelated', 'schedule', { call_id: '19124', refs: [{ kind: 'run', value: '10009' }] })
  await r.sync()
  await r.receiver.receive([itemRef(other)])
  r.claims.bind(other.id, lane, 'first')
  const result = scheduledResult(outcome, 'Backup report', [{ step: 'Verify', done: outcome !== 'failed' }])
  r.f.resultStatuses.set(call, [503])
  expect(r.claims.recordTurnResult(row.id, lane, 'first', result)).toBe(true)
  r.receiver.report([itemRef(row), itemRef(other)], exit, { half_done: true })
  await r.sync()
  expect(r.outcomes(row.id)).toEqual(['in_session'])
  expect(r.outcomes(other.id)).toEqual(['in_session', exit])
  expect(row.state).toBe('claimed')
  expect(r.claims.renewable(false)).toEqual([row.id])
  expect(r.claims.completed(row.id, row)).toBe(true)
  const restored = new OnsenClient(r.client.cfg)
  const claims = new Claims(r.file, restored, () => {}, () => {}, r.f.now)
  clean.push(() => { claims.stop(); restored.stop() })
  restored.watchItemReports(l => claims.replay(l), (...args) => claims.acknowledged(...args))
  claims.cutUnfinished()
  expect(claims.renewable(false)).toEqual([row.id])
  await restored.syncNow(true)
  expect(r.outcomes(row.id)).toEqual(['in_session', 'completed'])
  expect(r.f.scheduleCalls.get(call)!.result).toEqual(result)
  expect(claims.renewable(true)).toBeEmpty()
  expect(restored.pendingBytes()).toBe(0)
})

test.each(['running', 'completed'])('a redelivered schedule with an existing %s result skips session delivery', async state => {
  const r = rig(), call = '19123', run = '10008'
  await r.mode.probe()
  const row = r.f.add('54503', 'schedule', { call_id: call, refs: [{ kind: 'run', value: run }], reason: 'cut' })
  r.f.scheduleCalls.set(call, { id: call, run, result: { outcome: 'ok' } })
  r.f.callLookups.set(call, { status: 200, state })
  const { given, gone } = await r.receiver.receiveForSession([itemRef(row)], {})
  expect(given.size).toBe(0)
  expect(gone.has(row.id)).toBe(true)
  await r.sync()
  expect(r.outcomes(row.id)).toEqual(['completed'])
  expect(r.f.calls.filter(c => c.path.endsWith('/state'))).toBeEmpty()
})

test('a crash after the schedule result append preserves the original claim across restart', async () => {
  const r = rig()
  await r.mode.probe()
  const row = r.f.add('cut-schedule', 'schedule')
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, 'adam.reflex.31', 'turn')
  r.f.scheduleCalls.set('32', { id: '32', run: '42', result: null })
  const receipt = { claim: { item_id: row.id, claim_id: row.claim!.id }, call_id: '32', run_id: '42',
    event: 'scheduled', idem: 'keep-after-cut', body: { result: { outcome: 'ok' } } }
  r.client.recordCall(receipt)
  let ready = false
  r.client.cfg.fetch = ((url, init) => !ready && String(url).endsWith('/32/state')
    ? Promise.resolve(new Response(null, { status: 503 })) : fetch(url, init)) as typeof fetch
  await r.sync()
  r.claims.cutUnfinished()
  await r.sync()
  expect(r.outcomes(row.id)).toEqual(['in_session'])
  expect(r.client.pendingBytes()).toBeGreaterThan(0)
  ready = true
  const restored = new OnsenClient(r.client.cfg)
  clean.push(() => restored.stop())
  await restored.syncNow(true)
  expect(r.f.calls.filter(c => c.path.endsWith('/32/state')).map(c => c.key)).toEqual([receipt.idem])
  expect(r.outcomes(row.id)).toEqual(['in_session', 'completed'])
  expect(restored.pendingBytes()).toBe(0)
})

test('an unbound historical receipt never searches for another Call with the same run', async () => {
  const r = await pendingResult('schedule', true)
  r.f.scheduleCalls.set('987', { id: '987', run: '882', result: null })
  for (let i = 0; i < 2; i++) {
    const client = new OnsenClient(r.client.cfg)
    await client.syncNow(true)
    expect(client.pendingBytes()).toBeGreaterThan(0)
    expect(existsSync(client.rejected)).toBe(false)
  }
  expect(r.f.calls.filter(c => c.path.includes('ref_kind=run') || c.path.endsWith('/state'))).toEqual([])
  expect([...r.f.scheduleCalls.values()].map(c => c.result)).toEqual([null, null])
})

test.each([false, true])('a missing result closes its original Item across restart (completion already held: %s)', async early => {
  const r = rig()
  await r.mode.probe()
  const row = r.f.add('absent-run', 'schedule')
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, 'main', 'turn')
  const receipt = { call_id: '999', run_id: '900001', event: 'run', idem: 'missing-run', body: { result: { outcome: 'failed' } } }
  const claim = row.claim!.id
  r.client.recordCall({ ...receipt, claim: { item_id: row.id, claim_id: claim } })
  if (early) r.claims.report(row.id, 'completed')
  await r.sync()
  expect(row.state).toBe('completed')
  expect(r.claims.report(row.id, 'completed')).toBe(false) // late Stop cannot report it again
  const client = new OnsenClient(r.client.cfg)
  client.watchItemReports(l => r.claims.replay(l), (...args) => r.claims.acknowledged(...args))
  await client.syncNow(true)
  expect(r.claims.held()).not.toContain(row.id)
  expect(r.f.history.filter(h => h.item_id === row.id).map(h => [h.body.claim_id, h.body.outcome])).toEqual([[claim, 'in_session'], [claim, 'completed']])
  r.f.advance(46_000)
  expect(row.state).toBe('completed')
  expect((await r.receiver.receive([itemRef(row)])).given.size).toBe(0)
  expect(client.pendingBytes()).toBe(0)
  expect(r.logs.filter(l => l.includes('[error]') && l.includes('abandoned scheduler run 900001'))).toHaveLength(1)
  expect(r.f.calls.filter(c => c.path === '/v1/calls/999/state')).toHaveLength(1)
})

test.each(['accepted', 'archived', 'rejection'])('a legacy %s flag cannot retire a pending result without a direct PUT', async flag => {
  const r = await pendingResult('claim', true)
  const file = join(r.dir, 'scheduled-results.json'), ledger = JSON.parse(readFileSync(file, 'utf8'))
  const entry = ledger[Object.keys(ledger)[0]!]
  entry[flag] = flag === 'rejection' ? { putId: r.id, said: 'not found', code: 'not_found' } : true
  writeFileSync(file, JSON.stringify(ledger))
  let attempts = 0
  r.client.cfg.fetch = (async (url, init) => {
    if (String(url).endsWith('/' + r.id + '/state') && ++attempts === 1) return new Response(null, { status: 503 })
    return fetch(url, init)
  }) as typeof fetch
  const restored = new OnsenClient(r.client.cfg)
  await restored.syncNow(true)
  expect(restored.pendingBytes()).toBeGreaterThan(0)
  expect(r.outcomes(r.row!.id)).toEqual(['in_session'])
  await restored.syncNow(true)
  expect(attempts).toBe(2)
  expect(r.outcomes(r.row!.id)).toEqual(['in_session', 'completed'])
  expect(existsSync(restored.rejected)).toBe(false)
  expect(restored.pendingBytes()).toBe(0)
})

test('an old ambiguous refusal is verified by a direct PUT before the original claim finishes', async () => {
  const r = rig()
  await r.mode.probe()
  const row = r.f.add('upgraded', 'schedule')
  await r.receiver.receive([itemRef(row)])
  r.claims.bind(row.id, 'main', 'turn')
  await r.sync()
  const claim = row.claim!.id, key = JSON.stringify([row.id, claim])
  const receipt = { call_id: '998', run_id: '91', idem: 'old-404', event: 'run', body: { result: { outcome: 'ok' } } }
  const completion = { item_id: row.id, waitForResult: true, body: { outcome: 'completed', at: new Date().toISOString(), session_id: 'main', claim_id: claim } }
  writeFileSync(join(r.dir, 'scheduled-results.json'), JSON.stringify({ [key]: { receipt, completion, abandoned: true } }))
  writeFileSync(r.client.rejected, JSON.stringify({ why: 'abandoned scheduler run 91 result HTTP 404: not found', line: { k: 'c', r: receipt } }) + '\n')
  const upgraded = new OnsenClient(r.client.cfg)
  upgraded.watchItemReports(l => r.claims.replay(l), (...args) => r.claims.acknowledged(...args))
  await upgraded.syncNow(true)
  expect(row.state).toBe('completed')
  expect(r.outcomes(row.id)).toEqual(['in_session', 'completed'])
  expect(r.f.calls.filter(c => c.path.endsWith('/998/state'))).toHaveLength(1)
  expect(readFileSync(upgraded.rejected, 'utf8').trim().split('\n')).toHaveLength(1)
})

test.each(['scheduler run 900001', 'Call 999'])('J1: interleaved Item reports and restart retain the %s result error until its terminal 404', async target => {
  const r = rig()
  await r.mode.probe()
  let status = 403, attempts = 0, events = 0, otherResults = 0
  r.client.cfg.fetch = (async (url, init) => {
    if (String(url).endsWith('/events')) { events++; return Response.json({}) }
    if (String(url).endsWith('/v1/calls/second/state')) { otherResults++; return Response.json({ data: { state: 'completed' } }) }
    if (String(url).includes('/v1/calls/999/state')) { attempts++; return Response.json({ error: { message: 'refused' } }, { status }) }
    return fetch(url, init)
  }) as typeof fetch
  const ref = { call_id: '999', event: 'item-518-v1', idem: 'orphan' }, result = { outcome: 'failed' }
  r.client.recordCall(target === 'Call 999'
    ? { ...ref, kind: 'peer_call', body: { state: 'failed', session_id: 'main', at: new Date().toISOString(), result } }
    : { ...ref, run_id: '900001', body: { result } })
  await r.sync()
  r.client.recordEvent({ idem_key: 'after-refusal', agent: 'adam', client: 'telegram', chat: '1', target_client_msg_id: '1',
    kind: 'reaction', actor: 'main', at: new Date().toISOString() })
  r.client.recordCall({ call_id: 'second', run_id: 'later', event: 'next', idem: 'next-result', body: { result: { outcome: 'ok' } } })
  r.client.recordItemReport({ item_id: 'other', body: { outcome: 'cut', at: new Date().toISOString(), claim_id: 'another' } })
  await r.sync()
  const client = new OnsenClient(r.client.cfg)
  await client.syncNow(true)
  expect(r.logs.filter(l => l.includes('[error]') && l.includes(target))).toHaveLength(1)
  status = 404
  await client.syncNow(true)
  expect([attempts, events, otherResults]).toEqual([4, 1, 1])
  await new OnsenClient(r.client.cfg).syncNow(true)
  expect(attempts).toBe(4)
  expect(client.pendingBytes()).toBe(0)
  expect(r.logs.filter(l => l.includes('[error]') && l.includes(target))).toHaveLength(2)
  expect(readFileSync(client.rejected, 'utf8')).toContain('abandoned ' + target + ' result HTTP 404')
})

test('a 404 waits for a durable archive and never repeats its PUT, even after a restart', async () => {
  const r = rig()
  r.client.recordCall({ call_id: '999', run_id: 'missing', event: 'work', idem: 'archive-retry', body: { result: { outcome: 'ok' } } })
  mkdirSync(r.client.rejected)
  await r.sync()
  const retry = new OnsenClient(r.client.cfg)
  await retry.syncNow(true)
  expect(retry.pendingBytes()).toBeGreaterThan(0)
  expect(r.logs.filter(l => l.includes('[error]') && l.includes('abandoned'))).toHaveLength(1)
  const ledger = join(r.dir, 'scheduled-results.json'), pending = readFileSync(ledger)
  rmSync(retry.rejected, { recursive: true })
  await retry.syncNow(true)
  expect(retry.pendingBytes()).toBe(0)
  // Restore the exact crash window between a successful archive append and the ledger rename.
  writeFileSync(ledger, pending)
  const recovered = new OnsenClient(r.client.cfg)
  await recovered.syncNow(true)
  expect(recovered.pendingBytes()).toBe(0)
  expect(readFileSync(recovered.rejected, 'utf8').trim().split('\n')).toHaveLength(1)
  expect(r.logs.filter(l => l.includes('[error]') && l.includes('abandoned'))).toHaveLength(1)
  expect(r.f.calls.filter(c => c.path === '/v1/calls/999/state')).toHaveLength(1)
})

test('another Item can report while a schedule result HTTP request is still in flight', async () => {
  const r = rig(), started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  await r.mode.probe()
  const schedule = r.f.add('pending-network', 'schedule'), other = r.f.add('independent')
  await r.receiver.receive([itemRef(schedule), itemRef(other)])
  r.f.scheduleCalls.set('91', { id: '91', run: '92', result: null })
  r.client.cfg.fetch = (async (url, init) => {
    if (String(url).endsWith('/91/state')) { started.resolve(); await release.promise }
    return fetch(url, init)
  }) as typeof fetch
  r.client.recordCall({ claim: { item_id: schedule.id, claim_id: schedule.claim!.id }, event: 'schedule', idem: '92',
    run_id: '92', call_id: '91', body: { result: { outcome: 'ok' } } })
  r.claims.report(schedule.id, 'completed')
  const first = r.sync()
  await started.promise
  r.claims.report(other.id, 'completed')
  const next = r.sync()
  try {
    await until(() => other.state === 'completed')
    expect(schedule.state).toBe('claimed')
  } finally { release.resolve(); await Promise.all([first, next]) }
  expect(schedule.state).toBe('completed')
})

test('one receiver keeps its process UUID private for main, lane and roamer through terminal replay', async () => {
  const sid = crypto.randomUUID()
  const sessions = ['main', 'adam.worker.7', roamerSessionId('adam', sid)]
  for (const [i, session] of sessions.entries()) {
    const r = rig()
    await r.mode.probe()
    const row = r.f.add('audit-' + i)
    const ref = itemRef(row)
    if (i === 2) ref.target = { session_id: sid, claude_pid: 7, tmux: 'fixture', transcript: '/fixture/transcript' }
    await r.receiver.receive([ref])
    if (i === 2) r.claims.accept(sid, [row.claim!.id], 'turn', new Date().toISOString())
    else r.receiver.bind([ref], session, 'turn', sid)
    const local = JSON.parse(readFileSync(r.file, 'utf8')).claims[row.id]
    expect([local.session_id, local.registry_session]).toEqual([session, sid])
    await r.sync()
    r.claims.report(row.id, 'cut')
    const restored = new OnsenClient(r.client.cfg)
    restored.watchItemReports(line => r.claims.replay(line), (...args) => r.claims.acknowledged(...args))
    await restored.syncNow(true)
    const sent = r.f.history.filter(h => h.item_id === row.id).map(h => h.body)
    expect(sent.map(b => [b.outcome, b.session_id])).toEqual([['in_session', session], ['cut', session]])
    expect(JSON.stringify(sent)).not.toContain(sid)
  }
})

test('a call without a BTCC id persists its hop while the owning lane waits out a 429', async () => {
  const r = rig()
  await r.mode.probe()
  const originalDir = process.env.LANES_DIR, originalWakeDecide = process.env.LANES_WAKE_DECIDE
  process.env.LANES_DIR = r.dir
  process.env.LANES_WAKE_DECIDE = ''
  const L: typeof import('./lanes.ts') = await import(new URL('./lanes.ts?take-queued-hop', import.meta.url).href)
  try {
    const thread = 'eve#queued', lane = 'adam.worker.1', last = new Date(Date.now() - 10_000).toISOString()
    const path = join(r.dir, 'state.json')
    writeFileSync(path, JSON.stringify({
      lanes: { [lane]: { id: lane, kind: 'worker', status: 'idle', thread, runs: 0, last, last_limit_refusal: Date.now() } },
      threads: { [thread]: { id: thread, lane, peer: 'eve', hops: 1, tokens: 0, last, created: last } },
    }))
    writeFileSync(join(r.dir, 'router.json'), readFileSync(join(import.meta.dir, 'lanes-router.fleet.json')))
    L.lanesInit({ role: 'tg', agent: 'adam', workspaceDir: r.dir, transcriptDir: r.dir, httpPort: 0, log: () => {},
      authOk: () => false, registryNames: () => ['eve'], mainStatus: () => ({ state: 'idle' }),
      notifySession: async () => false, streamOpen: () => false })
    L.useItemReceiver(r.receiver)
    const row = r.f.add('lane-queued', 'call', { from: 'eve', call_id: '501', payload: { text: 'waiting' } })
    const decision = await L.routeEvent({ id: row.id, source: 'mesh', from: row.from, verified: true, thread, hop: 2,
      item_kind: 'peer_call', line: 'call', text: row.payload.text, onsen_items: [itemRef(row)], meta: {},
      notif: { method: 'notifications/claude/channel', params: { content: row.payload.text } } })
    expect(decision).toMatchObject({ target: 'lane', lane })
    expect(row.state).toBe('waiting')
    const saved = JSON.parse(readFileSync(path, 'utf8')).threads[thread]
    expect(saved).toMatchObject({ hops: 2, last: L.__lanesState().threads[thread]!.last })
    expect(saved.last).not.toBe(last)
  } finally {
    L.useItemReceiver(undefined)
    if (originalWakeDecide == null) delete process.env.LANES_WAKE_DECIDE
    else process.env.LANES_WAKE_DECIDE = originalWakeDecide
    if (originalDir == null) delete process.env.LANES_DIR
    else process.env.LANES_DIR = originalDir
  }
})

for (const closed of [false, true]) test('WO-227 take: three questions on a stopped thread wake main once, lane closed=' + closed, async () => {
  const r = rig()
  await r.mode.probe()
  const offers: string[] = []
  const inbox = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    if (new URL(req.url).pathname === '/lanes/offer') offers.push((await req.json()).notif.params.content)
    return Response.json({ offered: true })
  } })
  const saved = { LANES_DIR: process.env.LANES_DIR, LANES_INBOX_PORT: process.env.LANES_INBOX_PORT, LANES_WAKE_DECIDE: process.env.LANES_WAKE_DECIDE }
  Object.assign(process.env, { LANES_DIR: r.dir, LANES_INBOX_PORT: String(inbox.port), LANES_WAKE_DECIDE: closed ? 'adam' : '' })
  const L = (closed ? await import('./lanes.ts?take-stopped-closed') : await import('./lanes.ts?take-stopped-open')) as typeof import('./lanes.ts')
  const sid = crypto.randomUUID(), lane = 'adam.reflex.1', thread = 'eve#t-227', at = new Date().toISOString()
  const hook = (event: string, fields: object = {}) => L.__mainEvent({ event, pid: process.pid, session_id: sid, prompt_id: 'questions', ...fields })
  try {
    writeFileSync(join(r.dir, 'router.json'), readFileSync(join(import.meta.dir, 'lanes-router.fleet.json')))
    writeFileSync(join(r.dir, 'main-expected'), sid)
    L.lanesInit({ role: 'tg', agent: 'adam', workspaceDir: r.dir, transcriptDir: r.dir, httpPort: 0, log: () => {},
      authOk: () => false, registryNames: () => ['eve'], mainStatus: () => ({ state: 'idle' }), streamOpen: () => true,
      notifySession: async (_sid, n) => { offers.push((n.params as { content: string }).content); return true } })
    L.useItemReceiver(r.receiver)
    L.__noteMcpPid('mcp-main', process.pid)
    await hook('SessionStart', { source: 'startup' })
    const state = L.__lanesState()
    state.lanes[lane] = { id: lane, n: 1, kind: 'reflex', thread, status: closed ? 'closed' : 'idle', created: at, last: at,
      session_id: 's1', transcript: join(r.dir, 'lane.jsonl'), runs: 1, tokens_in: 0, tokens_out: 0 }
    state.threads[thread] = { id: thread, lane, peer: 'eve', hops: 7, tokens: 0, created: at, last: at,
      stopped: 'hop limit', stopped_at: at, state: closed ? 'closed' : 'open' }
    const route = async (id: string, quiet?: 'silent' | 'no_reply') => {
      const text = '請核對第 ' + id + ' 筆？'
      const row = r.f.add(id, 'call', { from: 'eve', call_id: id, payload: { text } })
      return L.routeEvent({ id, source: 'mesh', from: row.from, verified: true, thread, btcc_msg_id: id, text,
        item_kind: 'peer_call', line: 'call', no_reply: quiet === 'no_reply', urgency: quiet === 'silent' ? 'silent' : undefined,
        onsen_items: [itemRef(row)], meta: {}, notif: { method: 'notifications/claude/channel', params: { content: text } } })
    }
    for (const [id, kind] of [['227001', 'no_reply'], ['227002', 'silent']] as const) {
      expect(await route(id, kind)).toMatchObject({ target: 'ledger', thread })
      await r.sync()
      expect(r.outcomes(id)).toEqual(['completed'])
      expect(r.f.history.at(-1)!.body.note).toContain('只記帳')
    }
    expect(offers).toHaveLength(0)
    const ids = ['227003', '227004', '227005']
    L.holdMainOffers(60_000) // All three arrive before the next offer.
    for (const [i, id] of ids.entries()) {
      const d = await route(id)
      expect(d).toMatchObject({ target: 'main', thread })
      expect(d.batch).toBe(i ? true : undefined)
    }
    L.holdMainOffers(0)
    const queued = () => L.__main().items(row => !!row.onsen_items)
    await until(() => queued().filter(r => r.state === 'offered').length === 3)
    expect(offers).toHaveLength(1)
    expect(offers[0]).toContain('請核對第 227003 筆？')
    for (const id of ids.slice(1)) {
      expect(offers[0]).toContain('reply_to="' + id + '"')
      expect(L.ledgerQueryTool({ text: 'item-' + id + '-v1' })).toContain('請核對第 ' + id + ' 筆？')
    }
    await hook('UserPromptSubmit', { dids: queued().map(r => r.id) })
    await r.sync()
    expect(queued().map(r => r.state)).toEqual(['bound', 'bound', 'bound'])
    for (const [i, id] of ids.entries()) {
      expect(r.outcomes(id)).toEqual(['in_session'])
      expect(r.f.history.find(h => h.item_id === id)!.body.note).toBe('分流：已交主線' + (i ? '，併批' : '') + '（對話線已停止）')
    }
    await hook('Stop', { phase: 'final' })
    await L.__main().pump()
    expect(offers).toHaveLength(1)
    expect(state.threads[thread].state).toBe(closed ? 'closed' : 'open')
  } finally {
    L.useItemReceiver(undefined)
    inbox.stop(true)
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('a thread stop hands the triggering Item to main once and the next main delivery carries a later call as one searchable line', async () => {
  const r = rig()
  r.f.advance(-120_000) // peer holds use the daemon's own clock
  await r.mode.probe()
  const originalDir = process.env.LANES_DIR, originalWakeDecide = process.env.LANES_WAKE_DECIDE
  process.env.LANES_WAKE_DECIDE = ''
  process.env.LANES_DIR = r.dir
  const L = await import('./lanes.ts?take-thread-stop') as typeof import('./lanes.ts')
  const sid = crypto.randomUUID(), thread = 'eve#t-1544'
  const stamp = new Date().toISOString()
  const notices: unknown[] = [], offers: any[] = []
  const hook = (event: string, fields: object = {}) => L.__mainEvent({ event, pid: process.pid, session_id: sid, prompt_id: 'thread-stop', ...fields })
  try {
    writeFileSync(join(r.dir, 'router.json'), readFileSync(join(import.meta.dir, 'lanes-router.fleet.json')))
    writeFileSync(join(r.dir, 'main-expected'), sid)
    L.lanesInit({ role: 'tg', agent: 'adam', workspaceDir: r.dir, transcriptDir: r.dir, httpPort: 0, log: () => {},
      authOk: () => false, mainStatus: () => ({ state: 'idle' }), registryNames: () => ['eve', 'sonn'], notifySession: async (_sid, n) => { offers.push(n); return true }, streamOpen: () => true })
    L.__setMeshSend(async msg => { notices.push(msg); return { delivered: true, msgId: 300, text: 'sent' } })
    L.useItemReceiver(r.receiver)
    L.__noteMcpPid('mcp-main', process.pid)
    await hook('SessionStart', { source: 'startup' })
    L.__lanesState().threads[thread] = { id: thread, lane: 'main', peer: 'eve', hops: 6, tokens: 0, last: stamp, created: stamp }
    const route = (row: InboxItem, fields: Partial<import('./lanes.ts').InEvent> = {}) => L.routeEvent({ id: row.id, source: 'mesh', from: row.from, verified: true, thread, hop: 7,
      item_kind: row.kind === 'mail' ? 'peer_mail' : 'peer_call', line: row.kind === 'mail' ? 'mail' : 'call',
      no_reply: row.payload.no_reply, ...fields,
      text: row.payload.text.slice(0, 4000), ledger_text: row.payload.text, onsen_items: [itemRef(row)], meta: {}, notif: { method: 'notifications/claude/channel', params: { content: row.payload.text.slice(0, 4000) } } })

    const first = r.f.add('at-limit', 'call', { from: 'eve', call_id: '401', payload: { text: 'one last question' } })
    // The Item can become ineligible between peek and take. Two refusals must not
    // consume hops or leak a speculative last activity time into the next save.
    first.not_before = new Date(r.f.now() + 120_000).toISOString()
    for (let i = 0; i < 2; i++) expect(await route(first)).toMatchObject({ note: 'thread-stop Item not granted' })
    expect(L.__lanesState().threads[thread]).toMatchObject({ hops: 6, last: stamp })
    delete first.not_before
    const beforeHold = r.f.calls.length
    await L.lanesCommand('/lanes hold eve 15', 'joey')
    const savedThread = () => JSON.parse(readFileSync(join(r.dir, 'state.json'), 'utf8')).threads[thread]
    expect(savedThread()).toMatchObject({ hops: 6, last: stamp })
    const routes: string[] = []
    const heldPeek = new ItemPeek(r.mode, L.itemIndex, async row => { routes.push((await route(row)).rule) }, () => true)
    L.observeItemGates(() => heldPeek.reset())
    try {
      await heldPeek.poll()
      expect(routes).toEqual(['peer-hold'])
      expect(first.state).toBe('waiting')
      expect(r.f.calls.slice(beforeHold).some(c => c.path.endsWith('/take'))).toBe(false)
      expect(L.itemIndex().has(first.id)).toBe(false)
      expect(r.deadlines).toContain(L.__lanesState().holds!.eve!.until!)
      const before = r.f.calls.length
      await L.lanesCommand('/lanes release eve', 'joey')
      await until(() => routes.length > 1)
      expect(routes).toEqual(['peer-hold', 'thread-gate'])
      expect(r.f.calls.slice(before).filter(c => c.query.has('wait')).map(c => c.query.has('changed_after'))).toEqual([false])
    } finally { L.observeItemGates(); heldPeek.stop() }
    await r.sync()
    expect(r.outcomes(first.id)).toEqual(['reassigned'])
    expect(itemRef(first)).toMatchObject({ main: true, note: expect.stringContaining('hop 7') })
    expect(savedThread()).toMatchObject({ hops: 7, stopped: expect.stringContaining('hop 7') })
    expect((await route(first)).target).toBe('main')
    const delivery = () => L.__main().items(row => row.onsen_items?.[0].onsen_item_id === first.id)[0]
    await until(() => delivery()?.state === 'offered')
    await hook('UserPromptSubmit', { dids: [delivery()!.id] })
    await r.sync()
    expect(r.outcomes(first.id)).toEqual(['reassigned', 'in_session'])
    await hook('Stop', { phase: 'final' })
    r.f.advance(REGISTRY_SETTLE_MS + 1)
    r.claims.statusRecord(sid, 'idle', () => 0, 0)
    await r.sync()
    expect(r.outcomes(first.id)).toEqual(['reassigned', 'in_session', 'completed'])

    const body = '正文第一段\n' + '內文'.repeat(2500) + '\n最後一段'
    const later = r.f.add('already-stopped', 'call', { from: 'eve', call_id: '402', payload: { text: body } })
    const nOffers = offers.length
    expect(await route(later)).toMatchObject({ rule: 'thread-gate', target: 'main', batch: true })
    process.env.LANES_WAKE_DECIDE = 'adam'
    L.__mainMailThread('201380')
    const mailThread = L.__threadByKey('mail', '201380')!.id
    L.__lanesState().threads[mailThread]!.stopped = 'hop limit'
    const mail = takeMail(r)
    expect(await route(mail, { thread: mailThread, refs: { conversation: '201380' }, reply_to_id: '201380' })).toMatchObject({ rule: 'wake:owner-mail-main/thread-gate', target: 'main', batch: true })
    await L.__main().pump()
    expect(offers).toHaveLength(nOffers)
    expect([later.state, mail.state]).toEqual(['waiting', 'waiting'])
    expect(r.outcomes(later.id)).toEqual([])
    expect(notices).toHaveLength(1)

    const key = 'item-' + later.id + '-v' + later.version
    const rows = readFileSync(join(r.dir, 'routing.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(rows.find(row => row.event === key)).toMatchObject({ target: 'main', batch: true, wake_target: 'main_after_step:batch' })
    expect(L.ledgerQueryTool({ text: key })).toContain(body)
    const edited = body + '\n編輯後的末行'
    L.updateWaitingItem(itemRef(later), { content: edited, at: stamp })
    expect(L.ledgerQueryTool({ text: key })).toContain(edited)
    L.toMainForm({ id: 'lead', source: 'telegram', from: 'joey', text: '下一件事', meta: {},
      notif: { method: 'notifications/claude/channel', params: { content: '下一件事' } } })
    await until(() => offers.length > nOffers)
    const { content, meta } = offers.at(-1).params
    const lines = content.split('\n')
    expect(lines.filter((line: string) => line.includes(key))).toEqual([expect.stringMatching(/^• .*｜分流器｜thread-gate｜來自 eve｜全文：ledger_query\(/)])
    expect(lines.filter((line: string) => line.includes('wake:owner-mail-main/thread-gate'))).toEqual([expect.stringContaining('來自 sonn')])
    expect(content).toContain('下一件事')
    expect(content).not.toContain('正文第一段')
    expect(content).not.toContain(replyBody)
    expect(offers).toHaveLength(nOffers + 1)
    await hook('UserPromptSubmit', { prompt_id: 'batch', dids: meta.did.split(',') })
    await r.sync()
    expect(r.outcomes(later.id)).toEqual(['in_session'])
    await hook('Stop', { prompt_id: 'batch', phase: 'final' })
    r.f.advance(REGISTRY_SETTLE_MS + 1)
    r.claims.statusRecord(sid, 'idle', () => 0, 0)
    await r.sync()
    expect(r.outcomes(first.id)).toEqual(['reassigned', 'in_session', 'completed'])
    expect(r.outcomes(later.id)).toEqual(['in_session', 'completed'])
    expect(later.state).toBe('completed')
    // Completing a batched delivery does not answer the question in it.
    const answers = () => L.__events().mainObs(key).filter(o => o.kind === 'peer')
    expect(answers()).toMatchObject([{ to: 'eve', level: 'answer', state: 'handed' }])
    await L.mainSentTo('eve', null, null, 'another question', '900')
    expect(answers()).toHaveLength(1)
    await L.mainSentTo('eve', thread, key, 'the answer', '901')
    expect(answers()).toEqual([])
    expect(L.__events().mainObs('item-' + first.id + '-v1')).toContainEqual(expect.objectContaining({ kind: 'peer', to: 'eve' }))
    // Ruling 53: seeing the lookup line did not open or check the stored letter.
    expect(r.outcomes(mail.id)).toEqual(['in_session', 'completed'])
    expect(mail.events!.at(-1)?.kind).toBe('mail_unread')
    expect(mail.state).toBe('waiting')
    expect(Math.round((Date.parse(mail.not_before!) - Date.parse(mail.updated_at)) / 1000)).toBe(3600)
    expect(r.f.mail.get('201384')!.readBy).toBeUndefined()
    expect(r.f.calls.some(c => c.path === openPath)).toBe(false)
    expect(r.claims.completed(mail.id)).toBe(false)

    r.claims.stop()
    const restored = new Claims(r.file, r.client, () => {}, () => {}, r.f.now)
    clean.push(() => restored.stop())
    restored.cutUnfinished()
    expect(restored.completed(later.id)).toBe(true)
    L.useItemReceiver(new ItemReceiver(r.mode, restored, () => {}))
    r.client.watchItemReports(line => restored.replay(line), (...args) => restored.acknowledged(...args))
    const routed: string[] = []
    const peek = new ItemPeek(r.mode, L.itemIndex, async row => { routed.push(row.id); await route(row) }, () => true)
    // A fresh waiting row makes the full peek return immediately.
    const next = r.f.add('after-restart', 'call', { from: 'eve', payload: { text: 'new question' } })
    try { await peek.poll() } finally { peek.stop() }
    await r.sync()
    expect(routed).toEqual([next.id])
    expect(r.f.calls.filter(c => c.path.endsWith('/take') && c.body.item_ids.includes(later.id))).toHaveLength(1)
  } finally {
    L.useItemReceiver(undefined)
    L.__setMeshSend(null)
    if (originalWakeDecide == null) delete process.env.LANES_WAKE_DECIDE
    else process.env.LANES_WAKE_DECIDE = originalWakeDecide
    if (originalDir == null) delete process.env.LANES_DIR
    else process.env.LANES_DIR = originalDir
  }
})

test('1.59.40 (Epeius #203032; contract §4): a row handed back (not_taken) is not claimed again until the conversation changes', async () => {
  let ok = false
  const r = await mainRig(undefined, async () => ok), row = r.f.add('back')
  const did = r.enqueue(row)                                            // the write into the main fails: handed back once
  await until(() => r.offers.length === 1); await r.sync()
  expect(r.outcomes(row.id)).toEqual(['not_taken'])
  for (let i = 0; i < 5; i++) await r.m.pump()
  await r.sync()
  expect(r.outcomes(row.id)).toEqual(['not_taken'])                    // chiron 12-04 01:26Z: three in 8 s, then parked
  expect(r.offers.length).toBe(1)
  ok = true
  r.m.statusChanged()                                                   // the status record changed: it may be claimed again
  await until(() => r.offers.length === 2)
  await r.hook('UserPromptSubmit', { dids: [did] }); await r.sync()
  expect(r.outcomes(row.id)).toEqual(['not_taken', 'in_session'])
})

test('take resolves seen for delivered reply and pushed mail Items only, even without Call receipts', async () => {
  for (const kind of ['call', 'mail']) {
    let ok = false
    const r = await mainRig(300_000, async () => ok)
    const row = r.f.add('210', kind, { from: 'eve', payload: { text: '可以，做', no_reply: true, reply_to_id: 12 } })
    const guard = () => r.deliveries.options('main', 'eve', 'seen').if_no_newer_from
    const did = r.enqueue(row)
    await until(() => r.offers.length === 1); await r.sync()
    expect(guard()).toBeUndefined()
    ok = true
    r.m.statusChanged()
    await until(() => r.offers.length === 2)
    expect(guard()).toBeUndefined()  // offered only
    await r.hook('UserPromptSubmit', { dids: [did] })
    expect(guard()).toBe('cm210')
    await Bun.sleep(2)
    const start = Date.now()
    // A pull-mode peer message can be bound at a sibling tool boundary.
    r.m.enqueue('peer', { method: 'notifications/claude/channel', params: { content: 'NO', meta: { user: 'eve', onsen_peer_id: 'cm211' } } })
    await r.hook('PostToolUse', { tool_name: 'Bash' })
    expect(guard()).toBe('cm211')
    expect(r.deliveries.options('main', 'eve', 'seen', start)).toEqual({ if_no_newer_from: 'cm210', seen_ids: ['cm210'] })
    expect(r.deliveries.options('adam.mail.1', 'eve', 'seen')).toHaveProperty('error')
  }
})

for (const edge of ['boot','clear','compact','exit','background','stopped-clear','stopped-exit']) {
  test('answered at cut: ' + edge + ' retires only the answered Item', async () => {
    const r = await mainRig()
    r.claims.restoreMessageIds(r.journal)
    let live = r.receiver
    const sent = r.f.add('sent','message',{ message_id:'91' })
    const unpaid = r.f.add('unpaid','message',{ message_id:'92' })
    const done = await r.bind(sent)
    const remains = r.enqueue(unpaid)
    await r.hook('PostToolUse')
    await r.sync()
    expect(r.outcomes(unpaid.id)).toEqual(['in_session'])
    if (edge==='boot' || edge==='compact' || edge==='stopped-exit') {
      r.journal.write('msg',done,'bound',{handled_by: 'reply'})
    } else r.claims.reply('turn','conv','99',r.sid,'91')
    r.journal.write('msg',remains,'bound',{handled_by:'react'})
    if (edge==='background') {
      await r.hook('Stop',{phase:'final'})
      r.f.advance(REGISTRY_SETTLE_MS+1)
      r.status('idle',1)
    } else {
      if (edge.startsWith('stopped-')) {
        // Simulate an old daemon that already recorded a background claim.
        await r.hook('Stop',{phase:'final'})
        for (const row of [sent,unpaid]) r.claims.report(row.id,'background')
        await r.sync()
      }
      if (edge==='boot') {
        const c = new Claims(r.file,r.client,()=>{},()=>{},r.f.now)
        c.restoreMessageIds(r.journal)
        live = new ItemReceiver(r.mode,c,()=>{})
        clean.push(()=>c.stop())
        r.client.watchItemReports(l=>c.replay(l),(...a)=>c.acknowledged(...a))
        c.cutUnfinished()
        c.cutUnfinished()
        c.stop()
      } else if (edge.endsWith('exit')) await r.hook('SessionEnd',{reason:'other'})
      else await r.hook('SessionStart',{source:edge==='compact'?'compact':'clear',session_id:crypto.randomUUID()})
    }
    await r.sync()
    expect(r.outcomes(sent.id).filter(e=>e==='completed')).toHaveLength(1)
    expect(r.outcomes(sent.id)).not.toContain('cut')
    if (!['boot','compact','stopped-exit'].includes(edge)) expect(sent.response_message_ids).toEqual(['99'])
    expect(r.outcomes(unpaid.id).at(-1)).toBe(edge==='background'?'background':'cut')
    expect(r.m.items(x=>x.review_ids?.includes(done))).toEqual([])
    expect(JSON.stringify(r.offers.slice(1))).not.toContain('sent')
    if (edge!=='background') {
      expect(sent.state).toBe('completed')
      expect(unpaid.state).toBe('waiting')
      const next=await live.receive([itemRef(sent),itemRef(unpaid)])
      expect([...next.given]).toEqual([unpaid.id])
    }
  })
}

for (const command of ['stop','clear']) test('answered at cut: a real '+command+' reaches an already answered message', async () => {
  const r = await mainRig(), sent = r.f.add('sent','message',{message_id:'91'})
  await r.bind(sent)
  r.claims.reply('turn','conv','99',r.sid,'91')
  r.m.markEnd('asked',{from:sent.from,message_id:command},true)
  if (command === 'clear') await r.hook('SessionEnd',{reason:'clear'})
  else await r.hook('UserPromptSubmit',{prompt_id:'next'})
  await r.sync()
  expect(r.outcomes(sent.id)).toEqual(['in_session','stopped'])
  expect(r.f.history.find(l=>l.item_id===sent.id && l.body.outcome==='stopped')!.body.command_message_id).toBe(command)
})

test('answered at cut: the main boot path retires handled deliveries without a review', async () => {
  const r = await mainRig()
  const old = r.f.add('old','message',{message_id:'31'})
  const id = await r.bind(old)
  r.journal.write('msg',id,'bound',{handled_by:'reply'})
  const c = new Claims(r.file,r.client,()=>{},()=>{},r.f.now)
  clean.push(()=>c.stop())
  c.restoreMessageIds(r.journal)
  r.client.watchItemReports(l=>c.replay(l),(...args)=>c.acknowledged(...args))
  const live = new ItemReceiver(r.mode,c,()=>{})
  const started = createMain({...r.env,itemReceiver:()=>live})
  started.initMain()
  c.cutUnfinished()
  await r.sync()
  expect(r.outcomes(old.id)).toEqual(['in_session','completed'])
  expect(started.items(x=>x.review_ids?.includes(id))).toEqual([])
  await started.stop()
})

for (const edge of ['same','switch','offline']) {
  test('surviving background at restart: '+edge,async()=>{
    const r=await mainRig()
    const row=r.f.add('survives')
    await r.bind(row)
    await r.hook('Stop',{phase:'final'})
    r.f.advance(REGISTRY_SETTLE_MS+1)
    r.status('idle',1)
    await r.sync()
    expect(r.outcomes(row.id)).toEqual(['in_session','background'])
    const c=new Claims(r.file,r.client,()=>{},()=>{},r.f.now)
    clean.push(()=>c.stop())
    c.restoreMessageIds(r.journal)
    r.client.watchItemReports(l=>c.replay(l),(...a)=>c.acknowledged(...a))
    c.cutUnfinished()
    await r.sync()
    expect(r.outcomes(row.id)).toEqual(['in_session','background'])
    c.statusRecord(edge==='switch'?'other':r.sid,edge==='offline'?'offline':'idle',()=>1,0,true)
    if(edge==='same') {
      c.finalStop(r.sid,'next')
      c.statusRecord(r.sid,'idle',()=>0,0,true)
    }
    await r.sync()
    expect(r.outcomes(row.id)).toEqual(['in_session','background',edge==='same'?'completed':'cut'])
  })
}
for (const edge of ['clear','restart','stop','journal','top']) {
  test('no_reply after reading: '+edge, async()=>{
    const r=await mainRig()
    const row=r.f.add('quiet','call',{from:'eve',payload:{text:'news',no_reply: !['journal','top'].includes(edge)}})
    if(edge==='top') Object.assign(row,{no_reply:true})
    const did=await r.bind(row)
    r.claims.restoreMessageIds(r.journal)
    if(edge==='journal')r.journal.write('msg',did,'bound',{notif:{params:{meta:{no_reply:'true'}}}})
    if(edge==='clear')await r.hook('SessionStart',{source:'clear',session_id:crypto.randomUUID()})
    else if(edge==='restart')r.claims.cutUnfinished()
    else {
      await r.hook('Stop',{phase:'final'})
      r.f.advance(REGISTRY_SETTLE_MS+1)
      r.status('idle',1)
    }
    await r.sync()
    expect(r.outcomes(row.id)).toEqual(['in_session','completed'])
  })
}
