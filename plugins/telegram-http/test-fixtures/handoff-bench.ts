import { mainHookFields } from './main-tool.ts'
// Run from a connector checkout with Bun. Optionally pass another telegram-http
// directory to drive exactly the same hooks against the pre-release implementation.
import { sameKey, scheduledProblems, summaries } from './handoff-cases.ts'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

const comparing = !!process.argv[2]
const plugin = resolve(process.argv[2] || join(import.meta.dir, '..'))
const root = mkdtempSync(join(tmpdir(), 'handoffs-'))
const sid = randomUUID()
const realNow = Date.now
let now = realNow()
const minute = 60_000
const offers: any[] = []
const pushes: { at: number; text: string }[] = []
const rows: object[] = []
const lane = 'adam.reflex.1'
let number = 0, turn = 0
let menuOpen = false
try {
  Object.assign(process.env, { HOME: root, LANES_DIR: root, LANES_MAIN_COMMITMENTS: '0',
    LANES_TG_PORT: '0', LANES_INBOX_PORT: '0', GENESIS_LANES: '1' })
  copyFileSync(join(plugin, 'test-fixtures/lab-router.json'), join(root, 'router.json'))
  writeFileSync(join(root, 'main-expected'), sid)
  const L = await import(join(plugin, 'lanes.ts')) as typeof import('../lanes.ts')
  Date.now = () => now
  L.lanesInit({ role: 'tg', agent: 'adam', workspaceDir: root, transcriptDir: root, httpPort: 0, log: () => {},
    mainStatus: () => menuOpen ? { state: 'waiting' } : null,
    notifySession: async (_sid: string, n: any) => { offers.push(n.params); return true },
    streamOpen: () => true, toolsChanged: () => {}, authOk: () => false, registryNames: () => ['trader'],
    joeyChatId: () => '1', sendBot: async (_chat: string, text: string) => pushes.push({ at: now, text }) } as any)
  L.__lanesState().lanes[lane] = { id: lane, kind: 'reflex', n: 1, session_id: 's', thread: 'adam#bench',
    status: 'running', transcript: join(root, 'lane.jsonl'), runs: 1 } as any
  const M = L.__main(), E = L.__events()
  L.__noteMcpPid('fixture', process.pid)
  const hook = (event: string, args: object = {}) => L.__mainEvent({ event, session_id: sid, pid: process.pid, prompt_id: 'p' + turn,
    ...mainHookFields(event, join(root, 'main.jsonl')), ...args })
  assert((await hook('SessionStart', { source: 'startup' })).accepted)
  const pending: string[] = []
  type Route = 'mail' | 'call' | 'feed' | 'scheduled' | 'watch' | 'alert' | 'halt' | 'human' | 'joey'
  type Options = { via?: Route; status?: string; text?: string; original?: string; deadline?: string; receipt?: 'done' }
  const hand = async (key: string, source: string, urgency?: 'now' | 'can_wait', opts: Options = {}) => {
    const id = 'ev-' + ++number
    const { via = 'watch', status, text = key + ' ' + source, original = text, deadline } = opts
    const cls = via === 'joey' || via === 'scheduled' || via === 'alert' ? via : 'peer'
    const line = via === 'scheduled' ? 'call' : via === 'human' ? 'mail'
      : via === 'call' || via === 'mail' || via === 'feed' ? via : undefined
    const from = via === 'scheduled' ? 'scheduler' : via === 'joey' ? 'Joey' : via === 'human' ? 'guest' : 'trader'
    const trigger = via === 'watch' || via === 'halt' ? via : cls
    // Exercise local receipts without creating outbound scheduler or peer duties.
    E.open(id, { class: cls, owner: lane, lane, from, text: original, obligations: [] })
    L.__putQueue({ lane, state: 'leased', attempts: 1, ev: {
      id, from, source: via === 'joey' ? 'telegram' : 'mesh', text: original, meta: {}, line, trigger,
      item_kind: via === 'mail' ? 'peer_mail' : via === 'call' ? 'peer_call' : via,
      ...(via === 'human' && { from_kind: 'guest' }), run_status: status, deadline,
      notif: { method: 'notifications/claude/channel', params: { content: original, meta: {} } },
    } })
    const tok = { lane, runId: 'run-' + number, evId: id, cls, trigger, closers: [] } as any
    if (opts.receipt) {
      const receipt = await L.callLaneTool(tok, 'receipt', { outcome: opts.receipt, steps: [{ step: '查部位', done: true }] })
      assert.match(receipt, /receipt recorded/)
    }
    const result = await L.callLaneTool(tok, 'handoff_main', { text, peer: 'trader', source, key, ...(urgency && { urgency }) })
    assert.match(result, /handed to the main/)
    pending.push(id)
    await M.pump()
  }
  let checked = 0, reports = 0, used = 0
  const report = async (deliveredAtStop = false) => {
    let check = await hook('Stop', { stop_hook_active: deliveredAtStop })
    // An urgent offer may leave routine work for the Stop in that turn.
    if (check.block?.startsWith('這一輪先不要結束。')) {
      assert.match(check.block, /處理完由你回報 Joey 一次/)
      check = await hook('Stop', { stop_hook_active: true })
    }
    assert.match(check.block ?? '', /回 Joey 一句/)
    for (const id of pending) {
      assert(E.mainObs(id).some(o => o.kind === 'joey'), 'no duty for ' + id)
      assert(check.block?.includes('#' + id + ' '), 'Stop missing ' + id)
    }
    checked += pending.length
    reports++
    L.mainReplied(null, 1000 + turn)
    for (const id of pending.splice(0)) assert.equal(E.mainObs(id).length, 0)
    assert.equal((await hook('Stop', { stop_hook_active: true })).block, undefined)
    await hook('Stop', { phase: 'final' })
  }
  const drain = async () => {
    await M.pump()
    if (offers.length === used) return
    const offer = offers[used++]
    assert.match(offer.content, /處理完由你回報 Joey 一次/)
    if (M.handoffWakes && offer.meta.lane_digest) {
      const { hour, last_10m } = M.handoffWakes()
      assert(offer.content.includes(`交接喚醒主線 本小時 ${hour} 次，近 10 分鐘 ${last_10m} 次`))
    }
    turn++
    await hook('UserPromptSubmit', { dids: offer.meta.did.split(',') })
    await report()
  }
  const scenario = async (name: string, work: () => Promise<number>) => {
    now += 65 * minute
    const start = now
    const before = { offers: offers.length, checked, reports, pushes: pushes.length, sources: number }
    const midturn = await work()
    assert.equal(pending.length, 0, name)
    assert.equal(checked - before.checked, number - before.sources, name + ' lost a report duty')
    const notices = pushes.slice(before.pushes)
    const timed = name === 'one-tool-40m' || name === 'idle-menu'
    if (notices.length) assert(timed, name)
    rows.push({ name, wakes: offers.length - before.offers, midturn, checked: checked - before.checked, reports: reports - before.reports,
      ...(timed && { notices: notices.map(push => (push.at - start) / minute) }) })
  }
  const batch = async (name: string, count: number, send: (i: number) => Promise<void>) => {
    await scenario(name, async () => {
      for (let i = 0; i < count; i++) {
        await send(i)
        await drain()
        now += minute / 2
      }
      now += (5 - count / 2) * minute
      await drain()
      if (pending.length) {
        assert(comparing, name + ' still queued at minute five')
        now += 15 * minute
        await drain()
      }
      return 0
    })
  }
  for (const via of ['call', 'mail', 'feed', 'scheduled', 'watch'] as const) {
    await batch(via, summaries.length, i => hand(via + '-' + i, via, 'can_wait', {
      via, text: summaries[i], status: via === 'scheduled' ? 'ok' : undefined,
    }))
  }
  await batch('schedule-problems', scheduledProblems.length, i => {
    const [status, text] = scheduledProblems[i]!
    return hand('run-' + i, 'scheduler', 'can_wait', { via: 'scheduled', status, text })
  })
  await batch('lane-now', 3, i => hand('urgent-' + i, 'watch', 'now', { text: summaries[i] }))
  await batch('same-key', sameKey.length, i => {
    const [source, text] = sameKey[i]!
    return hand('change-12183', source, 'can_wait', { via: 'mail', text })
  })
  if (!comparing) assert.match(offers.at(-1).content, /來源：report、summary、ETA/)
  const begin = async () => { turn++; await hook('UserPromptSubmit', { dids: [] }) }
  const tool = async () => (await hook('PostToolUse', { tool_name: 'Agent' })).additionalContext ?? ''
  await scenario('same-key-now', async () => {
    await begin()
    await hand('change-12183', 'alert', 'can_wait', { via: 'alert' })
    await hand('change-12183', 'trader call', 'can_wait', { via: 'call' })
    await hand('change-12183', 'own watch', 'now')
    const mid = await tool()
    for (const source of ['alert', 'trader call', 'own watch']) assert(mid.includes('change-12183 ' + source))
    if (M.handoffWakes) assert.match(mid, /來源：alert、trader call、own watch/)
    await report()
    return 1
  })
  const urgent: [string, Options, ('now' | 'can_wait')?][] = [
    ['halt', { via: 'halt', text: '停止執行' }],
    ['Joey', { via: 'joey', text: '好' }],
    ['guest', { via: 'human', text: '收到' }],
    ['express', { via: 'mail', original: '【特急】對帳', text: '對帳摘要' }],
    ['mail-field', { via: 'mail', text: '定稿時間確認' }],
    ['mail-body', { via: 'mail', original: '截止 03:30Z', text: '定稿時間確認' }],
    ['mail-now', { via: 'mail', text: 'BTC position liquidated' }, 'now'],
    ['feed-now', { via: 'feed', text: 'BTC position liquidated' }, 'now'],
    ['receipt-now', { via: 'scheduled', receipt: 'done', text: 'BTC position liquidated' }, 'now'],
    ['receipt-failed-run', { via: 'scheduled', receipt: 'done', status: 'failed', text: '例行交件' }],
  ]
  for (const [name, opts, urgency = 'can_wait'] of urgent) await scenario(name, async () => {
    if (name === 'mail-body') now = new Date(now + 24 * 60 * minute).setUTCHours(3, 0, 0, 0)
    if (name === 'mail-field') opts.deadline = new Date(now + 60 * minute).toISOString()
    await begin()
    await hand(name, name, urgency, opts)
    const arrived = (await tool()).includes(opts.text!)
    if (!arrived) assert(comparing && (await hook('Stop')).block?.includes(opts.text!), name + ' lost')
    await report(!arrived)
    return Number(arrived)
  })
  await scenario('one-tool-40m', async () => {
    await begin()
    const start = now
    const text = '例行結果：API 回 500'
    await hand('long', 'watch', 'can_wait', { text })
    // One tool call. No PostToolUse, Stop or synthetic offers before it ends.
    for (const elapsed of [5 * minute, 10 * minute, 15 * minute - 1, 15 * minute, 16 * minute, 40 * minute]) {
      now = start + elapsed
      L.dueTick(now)
      if (!comparing) assert.equal(pushes.length, Number(elapsed >= 15 * minute))
    }
    if (!comparing) assert(pushes[0]!.text.includes(text) && pushes[0]!.text.includes('排隊已過 15 分鐘'))
    assert((await tool()).includes(text))
    assert(!(await tool()).includes(text))
    await report()
    return 1
  })
  await scenario('idle-menu', async () => {
    // Three actual offers use the longer batch delay. No tool hook or Stop
    // runs while the idle main waits for someone to dismiss the menu.
    for (let i = 0; i < 3; i++) { await hand('primer-' + i, 'watch', 'now'); await drain() }
    if (M.handoffWakes) assert.equal(M.handoffWakes().last_10m, 3)
    const start = now, before = pushes.length
    const text = '選單開啟時的例行結果'
    menuOpen = true
    await hand('blocked', 'watch', 'can_wait', { text })
    const ob = E.obsOf(E.get(pending[0]!)).find(o => o.kind === 'main')!
    if (!comparing) assert.equal(ob.due_at, start + 15 * minute)
    for (const elapsed of [5 * minute, 10 * minute, 15 * minute - 1, 15 * minute, 16 * minute, 20 * minute]) {
      now = start + elapsed
      await M.pump()
      assert.equal(offers.length, used)
      L.dueTick(now)
      if (!comparing) assert.equal(pushes.length - before, Number(elapsed >= 15 * minute))
    }
    assert(pushes[before]?.text.includes(text))
    menuOpen = false
    await drain()
    return 0
  })
  if (M.handoffWakes) {
    // The deadline can promote a handoff before the busy limit. A prior reply cannot pay for it.
    turn++
    await hook('UserPromptSubmit', { dids: [] })
    L.mainReplied(null, 900)
    await hand('routine-hidden', '例行交件', 'can_wait')
    await hand('near', '快到期', 'can_wait', { via: 'mail', deadline: new Date(now + 70 * minute).toISOString() })
    now += 11 * minute
    const mid = (await hook('PostToolUse', { tool_name: 'Read' })).additionalContext ?? ''
    assert.match(mid, /near 快到期/)
    assert(!mid.includes('routine-hidden'))
    assert.match((await hook('Stop')).block ?? '', /routine-hidden/)
    await report(true)
    // Three real wakes switch on the longer delay. A new stop is still immediate.
    for (let i = 0; i < 3; i++) { await hand('bad-' + i, 'failure', 'now'); await drain() }
    assert.equal(M.handoffWakes().last_10m, 3)
    await hand('later', 'routine', 'can_wait')
    now += 5 * minute
    await M.pump()
    assert.equal(offers.length, used)
    await hand('later', 'stop', 'now')
    assert.equal(offers.length, used + 1)
    assert(!offers.at(-1).content.includes('later routine'))
    turn++
    await hook('UserPromptSubmit', { dids: [offers[used++].meta.did] })
    assert.match((await hook('Stop')).block ?? '', /later routine/)
    await report(true)
    assert.equal(M.handoffWakes().last_10m, 4)
    await hand('budget', 'delivery', 'can_wait')
    now += 15 * minute - 1
    await drain()
    assert.equal(pending.length, 1)
    now++
    await drain()
    assert.equal(pending.length, 0)
    assert.equal(M.handoffWakes().last_10m, 1)
    const counts = M.handoffWakes()
    M.initMain()
    assert.deepEqual(M.handoffWakes(), counts)

    // A correction must not orphan the queued original. A report before the
    // correction reaches this turn cannot satisfy its own closing check.
    turn++
    await hook('UserPromptSubmit', { dids: [] })
    const correct = async (text: string) => {
      const result = await L.callLaneTool({ lane, runId: 'run-' + number, evId: 'ev-' + number,
        cls: 'peer', trigger: 'peer', closers: [] } as any, 'handoff_main',
      { text, peer: 'trader', key: 'repair', source: 'watch', urgency: 'can_wait' })
      assert.match(result, /correction/)
      const row = M.items(r => r.kind === 'handoff' && r.notif.params.content.includes(text)).at(-1)!
      assert(!pending.includes(row.event))
      pending.push(row.event)
    }
    await hand('repair', 'alert', 'can_wait')
    await correct('second reading')
    const both = (await hook('Stop')).block ?? ''
    assert.match(both, /repair alert/)
    assert.match(both, /second reading/)
    L.mainReplied(null, 901)
    for (const id of pending.splice(0)) assert.equal(E.mainObs(id).length, 0)
    await correct('final reading')
    assert(!(await hook('PostToolUse', { tool_name: 'Read' })).additionalContext?.includes('final reading'))
    assert.match((await hook('Stop')).block ?? '', /final reading/)
    await report(true)
  }
  console.log(JSON.stringify(rows))
} finally {
  Date.now = realNow
  rmSync(root, { recursive: true, force: true })
}
