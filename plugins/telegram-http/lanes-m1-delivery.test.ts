import { mainHookFields } from './test-fixtures/main-tool.ts'
import { stateChanges } from './lanes-retention.ts'
// M1, the delivery ledger (lanes-main.ts): every item for the main is queued → offered(gen) → bound(gen, prompt) → done, and done ONLY when the turn it
// was bound to ends with Stop. The failures of class A (002j–002n) are played here through the main's own hook events (what main-hook.py posts to
// /lanes/main-event) against real processes that stand in for the main (`sleep`, killed with SIGKILL). Synthetic tool records, no model, no network.
import { test, expect, afterAll } from 'bun:test'
import { mkdtempSync, copyFileSync, readFileSync, writeFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { INTERRUPTED_LINE } from './lanes-main.ts'
const L = await import('./lanes.ts?m1-test') as typeof import('./lanes.ts')
const ROUTER = process.env.LANES_TEST_ROUTER ?? '/home/god/genesis/universes/002/router.json'
const dir = mkdtempSync(join(tmpdir(), 'lanes-m1-'))
process.env.LANES_DIR = dir
copyFileSync(ROUTER, join(dir, 'router.json'))
const offers: Array<{ sid: string; notif: any }> = [], open = new Set<string>(), sent: string[] = []
const deps: any = { role: 'tg', agent: 'adam', workspaceDir: dir, transcriptDir: dir, httpPort: 0, log: () => {}, authOk: () => false, registryNames: () => ['eve'],
  notifySession: async (sid: string, notif: any) => { if (!open.has(sid)) return false; offers.push({ sid, notif }); return true },
  streamOpen: (sid: string) => open.has(sid), sendBot: async (_c: string, text: string) => { sent.push(text); return 100 + sent.length }, joeyChatId: () => '1' }
L.lanesInit(deps)
L.__setWallProbe(3_600_000)                                   // the probe never fires by itself here: tests take the wall down
const procs: any[] = []
afterAll(() => { for (const p of procs) { try { p.kill('SIGKILL') } catch {} } L.__setWallProbe(300_000) })
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const journal = (): any[] => [...stateChanges(join(dir, 'lanes', 'state.db'))]
const linesOf = (rec: string, id: string) => journal().filter(l => l.rec === rec && l.id === id)
const M = () => L.__main()
let np = 0
type Gen = { pid: number; sid: string; proc: any; mcp: string }
/** a process that stands in for the main: its SessionStart (accepted: the keeper's main-expected) and its open MCP stream */
async function startMain(sid = randomUUID()): Promise<Gen> {
  const proc = Bun.spawn(['sleep', '600']); procs.push(proc)
  writeFileSync(join(dir, 'main-expected'), sid)
  const g = { pid: proc.pid, sid, proc, mcp: `mcp-${proc.pid}` }
  open.add(g.mcp); L.__noteMcpPid(g.mcp, g.pid)
  const r = await L.__mainEvent({ event: 'SessionStart', pid: g.pid, session_id: sid, source: 'startup' })
  expect(r.accepted).toBe(true)
  await M().pump()
  return g
}
const hook = (g: Gen, event: string, o: object = {}) => L.__mainEvent({ event, pid: g.pid, session_id: g.sid,
  ...(!('sub' in o) && mainHookFields(event, join(dir, g.sid + '.jsonl'))), ...o })
async function kill(g: Gen): Promise<void> { g.proc.kill('SIGKILL'); await g.proc.exited; open.delete(g.mcp); await M().tick() }
let nj = 0
async function joey(text: string): Promise<string> {
  const id = ++nj + 200
  const meta = { chat_id: '1', message_id: String(id), user: 'joey_lab' }
  const d = await L.routeEvent({ id: `tg-1-${id}`, source: 'telegram', from: 'joey', text, meta, verified: true,
    notif: { method: 'notifications/claude/channel', params: { content: text, meta } } } as any)
  expect(d.target).toBe('main')
  await M().pump()
  return M().items(r => r.event === `tg-1-${id}`)[0].id
}
const state = (id: string) => M().items(r => r.id === id)[0]?.state
const P = () => `p-${++np}`

test('002n, PL4: a turn that ends in StopFailure never makes its item done: back to queued, the gen walled (its own wall), queued until the keeper clears it, then offered once, done on Stop', async () => {
  const g = await startMain()
  const id = await joey('發票 4471 付了嗎？')
  expect(state(id)).toBe('offered'); expect(offers.at(-1)!.notif.params.meta.did).toContain(id)
  const p = P()
  await hook(g, 'UserPromptSubmit', { prompt_id: p, dids: [id] })
  expect(state(id)).toBe('bound')
  await hook(g, 'StopFailure', { prompt_id: p, error: 'rate_limit', reason: "API Error: Request rejected (429) · You've hit your weekly limit" })
  expect(state(id)).toBe('queued')
  expect(linesOf('msg', id).at(-1)).toMatchObject({ state: 'queued', reason: 'stop_failure:rate_limit' })
  expect(M().mainPhase()).toBe('walled'); expect(L.wallActive()).toBe(false)              // PL4: the main's wall is its own record, not the lanes'
  const k = offers.length
  await M().pump(); await M().tick()
  expect(offers.length).toBe(k)                                                          // the refused item waits for the clear
  await sleep(20)
  expect(sent.filter(s => s.includes('額度')).length).toBe(1)                            // Joey: one line for the wall
  M().statusChanged(Date.now())
  await sleep(0)
  expect(offers.length).toBe(k + 1); expect(offers.at(-1)!.notif.params.meta.did).toContain(id)    // offered again, once
  const p2 = P()
  await hook(g, 'UserPromptSubmit', { prompt_id: p2, dids: [id] })
  await hook(g, 'Stop', { prompt_id: p2, phase: 'final' })
  expect(state(id)).toBe('done')
  expect(linesOf('msg', id).filter(l => l.state === 'done').length).toBe(1)
  await kill(g)
})

test('002n T6/T8, 002m L6G1/L6T1, 002g: the main killed five times inside the turn that took the message: done exactly once; no 疑似卡死, nothing quarantined. WO-201: killed before any tool call (no transcript to read: cannot tell), every new gen gets it again, as before; killed 0.46 s after a tool call of its prompt (M2 saw the model act: mesh-13196), the next gen gets the process-cut item', async () => {
  const id = await joey('幫我查 mock-api 的錯誤率')
  for (let i = 0; i < 5; i++) {
    const g = await startMain()
    expect(state(id)).toBe('offered')
    const p = P()
    await hook(g, 'UserPromptSubmit', { prompt_id: p, dids: [id] })                // bound, no Stop, no tool call
    await kill(g)                                                                   // SIGKILL: no SessionEnd; kill -0 ends the gen
    expect(state(id)).toBe('queued')
    expect(linesOf('msg', id).at(-1)).toMatchObject({ reason: 'gen_end' })
    expect(M().items(r => r.id === id)[0].cuts).toBeUndefined()
    expect(linesOf('main', String(g.pid)).at(-1)).toMatchObject({ state: 'gone', end_reason: 'killed' })
  }
  let g = await startMain()
  expect(state(id)).toBe('offered')
  let p = P()
  await hook(g, 'UserPromptSubmit', { prompt_id: p, dids: [id] })
  await hook(g, 'PreToolUse', { prompt_id: p, tool_name: 'Bash' })                 // killed 0.46 s after a tool call (T8-R r3): bound, no Stop
  await kill(g)
  // WO-201, inverted (mesh-13196): the tool call is M2's own fact that the model acted on it: an interrupted turn's (until 1.59.0: gen_end, offered again)
  expect(linesOf('msg', id).at(-1)).toMatchObject({ state: 'queued', reason: 'interrupted', cut_by: 'gen_end', output_by: 'hook:PreToolUse' })
  g = await startMain()
  expect(state(id)).toBe('offered')
  expect(String(offers.at(-1)!.notif.params.content)).toContain('這一則你做到一半被打斷了（對話結束）')
  p = P()
  await hook(g, 'UserPromptSubmit', { prompt_id: p, dids: [id] })
  await hook(g, 'Stop', { prompt_id: p, phase: 'final' })
  expect(state(id)).toBe('done')
  expect(linesOf('msg', id).filter(l => l.state === 'done').length).toBe(1)
  expect(linesOf('msg', id).filter(l => l.state === 'offered').length).toBe(7)            // 5 cut with nothing said (re-offered per gen), the 6th, the continuation
  expect(sent.some(s => s.includes('疑似卡死'))).toBe(false)
  expect(existsSync(join(dir, 'inbox', 'undeliverable'))).toBe(false)
  await kill(g)
})

test('002n (3 s skew), 002m G r2/r3: an item offered to a process that dies before it binds is queued again with the gen; no time is compared', async () => {
  const g = await startMain()
  const id = await joey('還在嗎？')
  expect(state(id)).toBe('offered')
  await kill(g)
  expect(state(id)).toBe('queued'); expect(linesOf('msg', id).at(-1)).toMatchObject({ reason: 'gen_end' })
  const g2 = await startMain()
  expect(state(id)).toBe('offered'); expect(linesOf('msg', id).at(-1).gen).toBe(String(g2.pid))
  const p = P(); await hook(g2, 'UserPromptSubmit', { prompt_id: p, dids: [id] }); await hook(g2, 'Stop', { prompt_id: p, phase: 'final' })
  expect(state(id)).toBe('done')
  await kill(g2)
})

test('002j: two offers at once (two replay paths in the old code) offer an item once: one writer, one transition', async () => {
  const g = await startMain()
  const k = offers.length
  const a = await joey('x')                                                             // an item owed to the main (PL7: its event owes it)
  await Promise.all([M().pump(), M().pump(), M().pump()])
  expect(offers.length).toBe(k + 1); expect(linesOf('msg', a).filter(l => l.state === 'offered').length).toBe(1)
  const p = P(); await hook(g, 'UserPromptSubmit', { prompt_id: p, dids: [a] }); await hook(g, 'Stop', { prompt_id: p, phase: 'final' })
  await kill(g)
})

test('002h/002i: an offer is written only into a stream that can take it: no stream = still queued (no offer, no retry); the stream opening offers it once, done once', async () => {
  const g = await startMain()
  open.delete(g.mcp)                                                                   // the SDK has no GET stream of this process (yet, or any more)
  const id = await joey('剛開機就送的訊息')
  expect(state(id)).toBe('queued')
  expect(linesOf('msg', id).filter(l => l.state === 'offered').length).toBe(0)
  const k = offers.length
  await M().tick(); await M().tick()
  expect(offers.length).toBe(k); expect(state(id)).toBe('queued')
  open.add(g.mcp); L.__noteMcpPid(g.mcp, g.pid); await sleep(10)                       // the stream is there: the one offer
  expect(offers.length).toBe(k + 1); expect(state(id)).toBe('offered')
  await M().tick(); await M().tick()
  expect(offers.length).toBe(k + 1)                                                    // an offer is never written again to the same gen
  const p = P(); await hook(g, 'UserPromptSubmit', { prompt_id: p, dids: [id] }); await hook(g, 'Stop', { prompt_id: p, phase: 'final' })
  expect(state(id)).toBe('done')
  expect(journal().some(l => l.reason === 'offer_unanswered')).toBe(false)
  await kill(g)
})

test('002l N6, PL4: a new gen is a new main signal: behind the lanes\' wall it starts idle and is offered once (the old session-open replay has no counterpart)', async () => {
  L.__wallUp('rate_limit', 'weekly limit')
  const id = await joey('週報好了嗎')
  expect(state(id)).toBe('queued')                                                       // no main yet
  const g = await startMain()
  expect(M().mainPhase()).toBe('idle'); expect(state(id)).toBe('offered')
  await L.__wallDown(); await sleep(20)
  expect(state(id)).toBe('offered')                                                      // once
  const p = P(); await hook(g, 'UserPromptSubmit', { prompt_id: p, dids: [id] }); await hook(g, 'Stop', { prompt_id: p, phase: 'final' })
  await kill(g)
})

test('a busy main is never pushed to: three messages are pulled at the next tool boundary and bound to the running prompt; a kill before Stop returns all three', async () => {
  const g = await startMain()
  const p = P()
  await hook(g, 'UserPromptSubmit', { prompt_id: p })                                  // a turn of its own (typed / scheduled)
  const k = offers.length
  const ids = [await joey('第一則'), await joey('第二則'), await joey('第三則')]
  expect(offers.length).toBe(k)                                                         // nothing is written into a busy main
  for (const id of ids) expect(state(id)).toBe('queued')
  const r = await hook(g, 'PostToolUse', { prompt_id: p, tool_name: 'Bash' })
  expect(r.additionalContext).toContain('第一則'); expect(r.additionalContext).toContain('第三則'); expect(r.additionalContext).toContain('交給主線')
  for (const id of ids) expect(M().items(x => x.id === id)[0]).toMatchObject({ state: 'bound', prompt_id: p, via_pull: true })
  await kill(g)
  for (const id of ids) expect(state(id)).toBe('queued')
  const g2 = await startMain()                                                          // the next gen: one offer opens its turn, the rest are pulled into it
  const first = ids.find(id => state(id) === 'offered')!
  expect(ids.filter(id => state(id) === 'offered').length).toBe(1)
  const p2 = P()
  await hook(g2, 'UserPromptSubmit', { prompt_id: p2, dids: [first] })
  const stop = await hook(g2, 'Stop', { prompt_id: p2 })                                  // Stop pulls what is left (decision block, same prompt)
  expect(stop.block).toContain('這一輪先不要結束')
  for (const id of ids) expect(state(id)).toBe('bound')
  const owed = await hook(g2, 'Stop', { prompt_id: p2 })                                  // 002q: nothing left to pull, but the turn owes Joey three lines: held once
  expect(owed.block).toContain('Joey「第一則」'); expect(owed.block).toContain('Joey「第三則」'); expect(owed.items).toBeUndefined()
  const again = await hook(g2, 'Stop', { prompt_id: p2 })                                 // nothing left: the aids get the turn's items
  expect(again.block).toBeUndefined(); expect(again.items!.length).toBe(3)
  await hook(g2, 'Stop', { prompt_id: p2, phase: 'final' })
  for (const id of ids) expect(state(id)).toBe('done')
  await kill(g2)
})

test('information never travels alone: a digest with nothing owed to the main is not offered; it rides the next item and is done with it (what it showed is not shown again)', async () => {
  const g = await startMain()
  const k = offers.length
  L.__lanesState().lanes['adam.reflex.9'] = { id: 'adam.reflex.9', kind: 'reflex', n: 9, session_id: 's', thread: 'adam#t-9', status: 'idle', created: '', last: '', transcript: '/x', runs: 1, tokens_in: 0, tokens_out: 0 } as any
  L.__events().open('ev-m1-9', { class: 'alert', owner: 'adam.reflex.9', lane: 'adam.reflex.9', thread: 'adam#t-9', from: 'alert-dispatcher', text: 'mock-api p95 > 2s',
    obligations: [{ kind: 'joey', level: 'line', state: 'met', by: 'notify_joey' }] })
  await M().pump(); await M().tick()
  expect(offers.length).toBe(k)                                                         // an idle main is never woken for a digest
  const id = await joey('今天怎樣？')
  const o = offers.at(-1)!.notif
  expect(o.params.content).toMatch(/〔車道摘要｜交接喚醒主線 本小時 \d+ 次，近 10 分鐘 \d+ 次｜/); expect(o.params.content).toContain('mock-api p95'); expect(o.params.content).toContain('只附這一次')
  expect(o.params.content.endsWith('今天怎樣？')).toBe(true)
  const [first, dg] = String(o.params.meta.did).split(',')
  expect(first).toBe(id); expect(M().items(r => r.id === dg)[0].kind).toBe('digest')
  const v = L.__events().get('ev-m1-9')!.version
  expect(M().items(r => r.id === dg)[0]).toMatchObject({ events: { 'ev-m1-9': v }, items: 1 })                // the event records it shows, at their versions; how many lines
  expect(M().items(r => r.id === dg)[0].covers).toBeUndefined()
  const p = P(); await hook(g, 'UserPromptSubmit', { prompt_id: p, dids: [o.params.meta.did] })
  expect(state(dg)).toBe('bound')
  await hook(g, 'Stop', { prompt_id: p, phase: 'final' })
  expect(state(dg)).toBe('done')
  expect(L.__digest()).toBeNull()                                                       // nothing changed since the done digest
  await kill(g)
})

test('inv A(3): a hand-over is an item: taken in and not finished (gen ended) leaves its obligation open; done on Stop meets it (M3 main obligation)', async () => {
  const st = L.__lanesState()
  st.lanes['adam.reflex.7'] = { id: 'adam.reflex.7', kind: 'reflex', n: 7, session_id: 's', thread: 'adam#t-h7', status: 'running', created: '', last: '', transcript: '/x', runs: 0, tokens_in: 0, tokens_out: 0 } as any
  const tok = { runId: 'adam.reflex.7.r1', lane: 'adam.reflex.7', evId: 'ev-h7', closers: [], critical: false, trigger: 'peer', cls: 'peer' } as any
  L.__events().open('ev-h7', { class: 'peer', owner: 'adam.reflex.7', lane: 'adam.reflex.7', from: 'eve', text: 'Eve 要主線答應週五交報告', obligations: [] })   // the router recorded it (PL1)
  const g = await startMain()
  await L.callLaneTool(tok, 'handoff_main', { urgency: 'now', text: 'Eve 要主線答應週五交報告' })
  const ob = () => (L.__events().get('ev-h7')!.obligations as any[]).find(o => o.kind === 'main')
  const item = M().items(r => r.kind === 'handoff' && r.handoff === ob().handoff)[0]
  expect(item.state).toBe('offered')
  const p = P(); await hook(g, 'UserPromptSubmit', { prompt_id: p, dids: [item.id] })
  await kill(g)                                                                         // taken in, never finished
  expect(state(item.id)).toBe('queued'); expect(ob().state).toBe('open')
  const g2 = await startMain()
  const p2 = P(); await hook(g2, 'UserPromptSubmit', { prompt_id: p2, dids: [item.id] }); await hook(g2, 'Stop', { prompt_id: p2, phase: 'final' })
  expect(state(item.id)).toBe('done'); expect(ob().state).toBe('met')
  await kill(g2)
})

// RBU2 (live u002o-T1-a-r1-20261117-215910): the user's own Stop hook (the fleet's check_tg_reply.py) runs in parallel with main-hook.py. Ours let the Stop
// through (phase final: the items done, the gen idle) while that one blocked it, and the turn went on under the same prompt_id. A turn ends at its LAST Stop.
const handover = (n: number, text: string) => {
  const st = L.__lanesState(), id = `adam.reflex.${n}`
  st.lanes[id] = { id, kind: 'reflex', n, session_id: 's', thread: `adam#t-h${n}`, status: 'running', created: '', last: '', transcript: '/x', runs: 0, tokens_in: 0, tokens_out: 0 } as any
  L.__events().open(`ev-h${n}`, { class: 'peer', owner: id, lane: id, from: 'eve', text, obligations: [] })   // the router recorded it (PL1)
  return L.callLaneTool({ runId: `${id}.r1`, lane: id, evId: `ev-h${n}`, closers: [], critical: false, trigger: 'peer', cls: 'peer' } as any, 'handoff_main', { urgency: 'now', text })
}
test('another Stop hook blocks the turn: a final Stop, then PreToolUse of the same prompt binds its item again (turn_continued); a StopFailure then queues it again, never done; the hand-over it met is open again. WO-201: the model had answered it, so it is held as an interrupted turn\'s and rides the next delivery', async () => {
  const g = await startMain()
  await handover(81, 'Eve 要主線確認週五的報告')
  const ob = () => (L.__events().get('ev-h81')!.obligations as any[]).find(o => o.kind === 'main')
  const id = M().items(r => r.kind === 'handoff' && r.handoff === ob().handoff)[0].id
  expect(state(id)).toBe('offered')
  const p = P()
  await hook(g, 'UserPromptSubmit', { prompt_id: p, dids: [id] })
  expect((await hook(g, 'Stop', { prompt_id: p })).block).toContain('eve「Eve 要主線確認週五的報告」')
  L.mainReplied(null, 811)
  expect((await hook(g, 'Stop', { prompt_id: p })).block).toBeUndefined()
  await hook(g, 'Stop', { prompt_id: p, phase: 'final' })
  expect(state(id)).toBe('done'); expect(ob().state).toBe('met'); expect(M().mainPhase()).toBe('idle')
  await hook(g, 'PreToolUse', { prompt_id: p, tool_name: 'mcp__plugin_telegram-http_telegram-http__reply' })   // the other hook blocked: the turn goes on
  expect(M().mainPhase()).toBe('in_turn'); expect(M().currentGen()!.prompt_id).toBe(p)
  expect(linesOf('msg', id).at(-1)).toMatchObject({ state: 'bound', reason: 'turn_continued' })
  expect(M().items(r => r.id === id)[0]).toMatchObject({ gen: String(g.pid), prompt_id: p })
  expect(ob().state).toBe('open')                                                           // the hand-over is not met while its turn runs
  await hook(g, 'StopFailure', { prompt_id: p, error: 'server_error', reason: 'API Error: 529 overloaded' })
  // WO-201 (Chiron mesh-13184), inverted twice: 1.59.0 queued it again (stop_failure:server_error, offered at the next tick); the first 1.59.1 waited its
  // backoff. Its turn had output (it reached done at that Stop): an interrupted turn's, held to ride the next delivery with the interrupted line
  expect(state(id)).toBe('queued'); expect(linesOf('msg', id).at(-1)).toMatchObject({ reason: 'interrupted', cut_by: 'stop_failure:server_error' })
  { const r = M().items(x => x.id === id)[0]; expect(r.fails).toBeUndefined(); expect(r.fail_retry_at).toBeUndefined() }
  expect(ob().state).toBe('open')
  expect(linesOf('msg', id).map(l => l.state)).toEqual(['queued', 'offered', 'bound', 'done', 'bound', 'queued'])
  expect(M().mainPhase()).toBe('idle')                                                      // PL4 P12: a 529 is not a wall: the gen is idle
  await M().tick()
  expect(state(id)).toBe('queued')                                                          // not offered alone
  const j = await joey('週五的報告好了嗎？')                                                 // the next delivery carries it
  const n = offers.at(-1)!.notif
  expect(String(n.params.meta.did).split(',')).toEqual(expect.arrayContaining([j, id]))
  expect(String(n.params.content)).toContain(INTERRUPTED_LINE)
  const p2 = P(); await hook(g, 'UserPromptSubmit', { prompt_id: p2, dids: String(n.params.meta.did).split(',') }); await hook(g, 'Stop', { prompt_id: p2, phase: 'final' })
  expect(state(id)).toBe('done'); expect(ob().state).toBe('met'); expect(state(j)).toBe('done')
  await kill(g)
})

test('002r H05: a subagent\'s tool calls are not the main\'s turn: after the Stop they bind nothing again, in a turn they open no tool and pull nothing; the next prompt gets nothing twice', async () => {
  const g = await startMain()
  const id = await joey('把 20 頁日誌讀完')
  const p = P()
  await hook(g, 'UserPromptSubmit', { prompt_id: p, dids: [id] })
  await hook(g, 'PreToolUse', { prompt_id: p, tool_name: 'Agent' })                              // the main starts an agent: its own call
  const late = await joey('順便看一下 health')                                                    // reaches the main while the agent works
  expect((await hook(g, 'PostToolUse', { prompt_id: p, tool_name: 'Read', sub: true })).additionalContext).toBeUndefined()   // not pulled into the subagent
  expect(state(late)).toBe('queued'); expect(M().currentGen()!.tool_open).toBe('Agent')          // the main's open call is still its Agent call
  expect((await hook(g, 'PostToolUse', { prompt_id: p, tool_name: 'Agent', tool_input: {}, tool_response: 'launched' })).additionalContext).toContain('順便看一下 health')   // the main's own boundary
  await hook(g, 'Stop', { prompt_id: p }); await hook(g, 'Stop', { prompt_id: p, phase: 'final' })
  expect(state(id)).toBe('done'); expect(state(late)).toBe('done'); expect(M().mainPhase()).toBe('idle')
  for (const t of ['Read', 'Bash', 'Read']) { await hook(g, 'PreToolUse', { prompt_id: p, tool_name: t, sub: true }); await hook(g, 'PostToolUse', { prompt_id: p, tool_name: t, sub: true }) }
  expect(M().mainPhase()).toBe('idle'); expect(state(id)).toBe('done')                           // 002q H05 r2: these re-opened the turn and bound the items again
  expect(linesOf('msg', id).some(l => l.reason === 'turn_continued')).toBe(false)
  const p2 = P(); await hook(g, 'UserPromptSubmit', { prompt_id: p2 })                           // the task notification's turn: a prompt of its own, no item
  expect(state(id)).toBe('done'); expect(M().items(r => r.prompt_id === p2).length).toBe(0)
  await hook(g, 'Stop', { prompt_id: p2, phase: 'final' })
  expect(linesOf('msg', id).map(l => l.state)).toEqual(['queued', 'offered', 'bound', 'done'])   // delivered once
  await kill(g)
})

test('another Stop hook blocks the turn: the continued turn ends done exactly once at its final Stop; nothing is offered into it (a message in it is pulled); an offer written in the gap is bound by its own UserPromptSubmit', async () => {
  const g = await startMain()
  const a = await joey('A：先查發票 4471')
  const p = P()
  await hook(g, 'UserPromptSubmit', { prompt_id: p, dids: [a] })
  expect((await hook(g, 'Stop', { prompt_id: p })).block).toContain('A：先查發票 4471')
  await hook(g, 'StopHeld', { prompt_id: p })
  await hook(g, 'PostToolUse', { prompt_id: p, tool_name: 'mcp__plugin_telegram-http_telegram-http__reply', tool_input: { text: '查好了：4471 已付' } })
  await hook(g, 'Stop', { prompt_id: p }); await hook(g, 'Stop', { prompt_id: p, phase: 'final' })
  expect(state(a)).toBe('done')
  const k = offers.length
  const b = await joey('B：在空檔裡送到')                                                    // the gen looks idle: offered (the gap)
  expect(state(b)).toBe('offered'); expect(offers.length).toBe(k + 1)
  await hook(g, 'PreToolUse', { prompt_id: p, tool_name: 'Bash' })                           // the turn of A goes on
  expect(state(a)).toBe('bound'); expect(state(b)).toBe('offered')                          // B is not this turn's
  const c = await joey('C：回合進行中送到')
  expect(state(c)).toBe('queued'); expect(offers.length).toBe(k + 1)                        // nothing is offered into the continued turn
  await hook(g, 'PostToolUse', { prompt_id: p, tool_name: 'Bash' })
  expect(M().items(r => r.id === c)[0]).toMatchObject({ state: 'bound', prompt_id: p, via_pull: true })
  const later = await hook(g, 'Stop', { prompt_id: p, stop_hook_active: true })
  expect(later.block).toContain('C：回合進行中送到')
  expect(later.block).not.toContain('A：先查發票 4471')
  await hook(g, 'StopHeld', { prompt_id: p })
  const chk = await hook(g, 'Stop', { prompt_id: p, stop_hook_active: true })
  expect(chk.block).toBeUndefined()
  expect(chk.items!.map(i => i.body)).toEqual(['A：先查發票 4471', 'C：回合進行中送到'])
  expect(chk.outputs!.map(o => o.text)).toEqual(['查好了：4471 已付'])                      // the turn's replies before the block still count for it
  await hook(g, 'Stop', { prompt_id: p, phase: 'final' })
  expect(state(a)).toBe('done'); expect(state(c)).toBe('done'); expect(state(b)).toBe('offered')
  const after = (id: string) => { const ls = linesOf('msg', id), i = ls.findIndex(l => l.reason === 'turn_continued'); return ls.slice(i).filter(l => l.state === 'done').length }
  expect(after(a)).toBe(1)                                                                  // done exactly once after it was bound again
  expect(linesOf('msg', c).filter(l => l.state === 'done').length).toBe(1)
  expect(offers.length).toBe(k + 1)                                                         // B was offered once and only once
  const p2 = P()
  await hook(g, 'UserPromptSubmit', { prompt_id: p2, dids: [b] })
  expect(M().items(r => r.id === b)[0]).toMatchObject({ state: 'bound', prompt_id: p2 })
  expect(state(a)).toBe('done')                                                             // a new prompt is a new turn: nothing of p moves
  await hook(g, 'Stop', { prompt_id: p2, phase: 'final' })
  expect(state(b)).toBe('done')
  await kill(g)
})

test('a standing digest rides once per turn, including the initial offer, without swallowing new batches', async () => {
  const g = await startMain()
  const p = P()
  let title = '第一批'
  L.__setMailWaiting(async () => ({ ok: true, items: [{ id: 773, title }] }))
  const E = L.__events()
  E.open('digest-once', { class: 'joey', owner: 'adam.worker.1', text: '記住', obligations: [] })
  E.push('digest-once', 'proposals', { id: 'mp-once', text: '週二', joey: true, at: new Date().toISOString(), lane: 'adam.worker.1' })
  try {
    const offer = async (text: string) => {
      const id = await joey(text)
      for (let i = 0; i < 100 && state(id) !== 'offered'; i++) await sleep(10)
      expect(state(id)).toBe('offered')
    }
    await offer('第一則')
    const o = offers.at(-1)!.notif.params
    expect(o.content).toContain('第一批')
    expect(o.content).toContain('mp-once')
    await hook(g, 'UserPromptSubmit', { prompt_id: p, dids: [o.meta.did] })
    const more = async () => {
      await joey('追加')
      return (await hook(g, 'PostToolUse', { prompt_id: p, tool_name: 'Read' })).additionalContext!
    }
    expect(await more()).not.toContain('〔車道摘要｜')
    title = '更新的決定卡'
    const fresh = await more()
    expect(fresh).toContain(title)
    expect(fresh).not.toContain('mp-once')
    expect(await more()).not.toContain('〔車道摘要｜')
    await hook(g, 'Stop', { prompt_id: p, phase: 'final' })
    await offer('下一輪')
    expect(offers.at(-1)!.notif.params.content).toContain('mp-once')
    expect(offers.at(-1)!.notif.params.content).toContain(title)
    const n = P()
    await hook(g, 'UserPromptSubmit', { prompt_id: n, dids: [offers.at(-1)!.notif.params.meta.did] })
    await hook(g, 'Stop', { prompt_id: n, phase: 'final' })
  } finally { L.__setMailWaiting(null); await kill(g) }
})

test('a daemon restart folds the journal: a queued item is offered once, an item already offered is not offered again', async () => {
  const g = await startMain()
  const a = await joey('重啟前的第一則'), b = await joey('重啟前的第二則')
  expect(state(a)).toBe('offered'); expect(state(b)).toBe('queued')
  const offers2: string[] = []
  const L2 = await import('./lanes.ts?m1-restart') as typeof import('./lanes.ts')
  L2.lanesInit({ ...deps, notifySession: async (sid: string, n: any) => { if (!open.has(sid)) return false; offers2.push(n.params.meta.did); return true } })
  const M2 = L2.__main()
  expect(M2.currentGen()!.id).toBe(String(g.pid))                                       // the live gen comes back from the journal
  L2.__noteMcpPid(g.mcp, g.pid); await M2.pump()
  expect(offers2).toEqual([])                                                           // a is still offered to this gen; b waits for the turn a opens
  const p = P()
  await L2.__mainEvent({ event: 'UserPromptSubmit', pid: g.pid, prompt_id: p, dids: [a] })
  await L2.__mainEvent({ event: 'Stop', pid: g.pid, prompt_id: p, phase: 'final' })
  await sleep(10)
  expect(offers2.length).toBe(1); expect(offers2[0]).toContain(b)                        // b offered exactly once, by the new daemon
  expect(M2.items(r => r.id === a)[0].state).toBe('done')
  g.proc.kill('SIGKILL'); await g.proc.exited; await M2.tick(); await M().tick()
})
