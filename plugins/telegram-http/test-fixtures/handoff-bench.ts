// Run from a connector checkout with Bun. Optionally pass another telegram-http
// directory to drive exactly the same hooks against the pre-release implementation.
import { deliveries, sameKey, updates, urgentDespiteWait, urgentHandoffs } from './handoff-cases.ts'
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
const pushes: string[] = []
const rows: object[] = []
const lane = 'adam.reflex.1'
let number = 0, turn = 0
try {
  Object.assign(process.env, { HOME: root, LANES_DIR: root, LANES_MAIN_COMMITMENTS: '0',
    LANES_TG_PORT: '0', LANES_INBOX_PORT: '0', GENESIS_LANES: '1' })
  copyFileSync(join(plugin, 'test-fixtures/lab-router.json'), join(root, 'router.json'))
  writeFileSync(join(root, 'main-expected'), sid)
  const L = await import(join(plugin, 'lanes.ts')) as typeof import('../lanes.ts')
  Date.now = () => now
  L.lanesInit({ role: 'tg', agent: 'adam', workspaceDir: root, transcriptDir: root, httpPort: 0, log: () => {},
    notifySession: async (_sid: string, n: any) => { offers.push(n.params); return true },
    streamOpen: () => true, toolsChanged: () => {}, authOk: () => false, registryNames: () => ['trader'],
    joeyChatId: () => '1', sendBot: async (_chat: string, text: string) => pushes.push(text) } as any)
  L.__lanesState().lanes[lane] = { id: lane, kind: 'reflex', n: 1, session_id: 's', thread: 'adam#bench',
    status: 'running', transcript: join(root, 'lane.jsonl'), runs: 1 } as any
  const M = L.__main(), E = L.__events()
  L.__noteMcpPid('fixture', process.pid)
  const hook = (event: string, args: object = {}) => L.__mainEvent({ event, session_id: sid, pid: process.pid, prompt_id: 'p' + turn, ...args })
  assert((await hook('SessionStart', { source: 'startup' })).accepted)
  const pending: string[] = []
  const hand = async (key: string, source: string, urgency?: string, deadline?: string, trigger = 'peer', text = key + ' ' + source) => {
    const id = 'ev-' + ++number
    const cls = trigger === 'joey' || trigger === 'telegram' ? 'joey' : trigger === 'scheduled' ? 'scheduled' : 'peer'
    E.open(id, { class: cls, owner: lane, lane, from: cls === 'joey' ? 'Joey' : 'trader', text, obligations: [] })
    const result = await L.callLaneTool({ lane, runId: 'run-' + number, evId: id, cls, trigger, closers: [] } as any,
      'handoff_main', { text, peer: 'trader', source, key, ...(urgency && { urgency }), deadline })
    assert.match(result, /handed to the main/)
    pending.push(id)
    await M.pump()
  }
  let checked = 0, reports = 0, used = 0
  const report = async (deliveredAtStop = false) => {
    const check = await hook('Stop', { stop_hook_active: deliveredAtStop })
    for (const id of pending) assert(E.mainObs(id).some(o => o.kind === 'joey'))
    if (!comparing || check.block) {
      assert.match(check.block ?? '', /回 Joey 一句/)
      for (const id of pending) assert(check.block?.includes('#' + id + ' '), 'Stop missing ' + id)
      checked += pending.length
      reports++
    }
    // Clear the turn even on a comparison build that missed the reminder.
    // Count only replies prompted by a real Stop check.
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
    const before = [offers.length, checked, reports]
    const midturn = await work()
    assert.equal(pending.length, 0)
    rows.push({ name, wakes: offers.length - before[0]!, midturn, checked: checked - before[1]!, reports: reports - before[2]! })
  }
  for (const [name, texts] of [['deliveries', deliveries], ['updates', updates]] as const) {
    await scenario(name, async () => {
      for (const [i, text] of texts.entries()) {
        const kind = /^(排程|例行檢查|Scheduled)/.test(text) ? 'scheduled' : 'peer'
        await hand(name + '-' + i, kind, undefined, undefined, kind, text)
        await drain()
        now += minute / 2
      }
      await drain()
      return 0
    })
  }
  await scenario('same-key', async () => {
    for (const [source, text] of sameKey) {
      await hand('change-12183', source, undefined, undefined, 'peer', text)
      await drain()
      now += minute
    }
    now += 2 * minute
    await drain()
    if (!comparing) assert.match(offers.at(-1).content, /來源：report、summary、ETA/)
    return 0
  })
  await scenario('same-key-now', async () => {
    turn++
    await hook('UserPromptSubmit', { dids: [] })
    // All three are waiting at the same boundary. No waiting for more sources.
    for (const [kind, source] of [['alert', 'alert'], ['peer_call', 'trader call'], ['watch', 'own watch']] as const) {
      await hand('change-12183', source, undefined, undefined, kind)
    }
    const mid = (await hook('PostToolUse', { tool_name: 'Read' })).additionalContext ?? ''
    for (const source of ['alert', 'trader call', 'own watch']) assert(mid.includes('change-12183 ' + source))
    if (M.handoffWakes) assert.match(mid, /來源：alert、trader call、own watch/)
    await report()
    return 1
  })
  await scenario('stop', async () => {
    turn++
    await hook('UserPromptSubmit', { dids: [] })
    await hand('STOP', 'urgent stop')
    const mid = await hook('PostToolUse', { tool_name: 'Read' })
    assert.match(mid.additionalContext ?? '', /STOP urgent stop/)
    await report()
    return 1
  })
  for (const [urgency, cases] of [[undefined, urgentHandoffs], ['can_wait', urgentDespiteWait]] as const) {
    for (const [kind, text] of cases) await scenario((urgency ? urgency + ' ' : '') + kind + ' ' + text, async () => {
      if (text.includes('03:30Z')) {
        const tomorrow = new Date(now + 24 * 60 * minute)
        now = tomorrow.setUTCHours(3, 0, 0, 0)
      }
      turn++
      await hook('UserPromptSubmit', { dids: [] })
      await hand('urgent-' + turn, 'lane', urgency, undefined, kind, text)
      const mid = await hook('PostToolUse', { tool_name: 'Read' })
      const arrived = !!mid.additionalContext?.includes(text)
      if (!arrived) assert((await hook('Stop')).block?.includes(text), kind + ' lost: ' + text)
      await report(!arrived)
      return Number(arrived)
    })
  }
  await scenario('busy-45m', async () => {
    turn++
    await hook('UserPromptSubmit', { dids: [] })
    // Both versions recognize this result, isolating the busy limit.
    const text = '排程作業已完成，0 次失敗，沒有異常。'
    await hand('busy-45m', 'scheduler', undefined, undefined, 'scheduled', text)
    const start = now
    let midturn = 0
    for (const elapsed of [0, 11 * minute, 15 * minute - 1, 15 * minute, 45 * minute]) {
      now = start + elapsed
      L.dueTick(now)
      assert.equal(pushes.length, 0, pushes.join('\n'))
      const mid = await hook('PostToolUse', { tool_name: 'Read' })
      const arrived = !!mid.additionalContext?.includes(text)
      if (!comparing) assert.equal(arrived, elapsed === 15 * minute, 'delivery at ' + elapsed)
      if (arrived) midturn++
    }
    if (!midturn) assert((await hook('Stop')).block?.includes(text))
    await report(!midturn)
    L.dueTick(now + 10 * minute)
    assert.equal(pushes.length, 0, pushes.join('\n'))
    return midturn
  })
  if (M.handoffWakes) {
    // The deadline can promote a handoff before the busy limit. A prior reply cannot pay for it.
    turn++
    await hook('UserPromptSubmit', { dids: [] })
    L.mainReplied(null, 900)
    await hand('routine-hidden', '例行交件', 'can_wait')
    await hand('near', '快到期', 'can_wait', new Date(now + 70 * minute).toISOString())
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
