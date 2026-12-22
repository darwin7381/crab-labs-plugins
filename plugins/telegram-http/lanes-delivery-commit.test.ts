import { mainToolUse } from './test-fixtures/main-tool.ts'
import { afterEach, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMain, type MainEnv } from './lanes-main.ts'
import { Journal } from './lanes-state.ts'
import { openState } from './lanes-store.ts'
import { Database } from 'bun:sqlite'
import { Claims } from './onsen-claims.ts'
import { ItemReceiver } from './onsen-receive.ts'

const quiet = () => {}
const sid = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const cleanups:Array<()=>Promise<void>> = []
afterEach(async()=>{ for (const cleanup of cleanups.splice(0)) await cleanup() })
function fixture() {
  const root = mkdtempSync(join(tmpdir(),'delivery-')), file = join(root,'state.db')
  const journal = new Journal(file)
  const gen = journal.write('main','123','idle',{pid:123,session_id:sid})!
  const db = journal['store']!.db
  const offers:string[] = []
  const env:MainEnv = {journal,agent:'me',info:()=>null,memberState:()=> 'idle',log:quiet,
    streamOpen:()=>true,pidAlive:()=>true,done:quiet,undone:quiet,tellJoey:quiet,
    genChanged:quiet,refused:quiet,context:()=>'',expectedSession:()=>[sid],
    offer:async n=>{offers.push((n.params as any).meta.did); return true}}
  const main = createMain(env)
  main.initMain()
  cleanups.push(async()=>{ await main.stop(); journal.close(); rmSync(root,{recursive:true,force:true}) })
  const notif = {method:'notifications/claude/channel',params:{content:'one',meta:{}}}
  const transcript = join(root, 'main.jsonl')
  const submit = () => main.mainEvent({event:'UserPromptSubmit',pid:123,session_id:sid,prompt_id:'p',dids:['one'],transcript_path:transcript})
  return {main,env,submit,gen,db,root,file,journal,offers,notif,transcript}
}

const toolRow = (id: string) => ({ type: 'assistant', sessionId: sid, promptId: 'p', isSidechain: false,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: {} }] } })

const resultRow = (id: string) => ({ type: 'user', sessionId: sid, promptId: 'p', isSidechain: false,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } })
const appendRows = (path: string, ...rows: object[]) => appendFileSync(path, rows.map(r => JSON.stringify(r) + '\n').join(''))

async function waitingForMain() {
  const { main, env, journal, root, notif, transcript } = fixture()
  const logs: string[] = []
  const turn = { pid: 123, session_id: sid, prompt_id: 'p' }
  await main.mainEvent({ ...turn, event: 'UserPromptSubmit', transcript_path: transcript })
  env.log = (_, text) => { if (text.startsWith('lanes: pull ')) logs.push(text) }
  journal.write('msg', 'one', 'queued', { kind: 'joey', via: 'tg', notif })
  const post = (tool_use_id?: string, extra = {}) =>
    main.mainEvent({ ...turn, event: 'PostToolUse', tool_name: 'Read', tool_use_id, ...extra })
  return { main, env, journal, root, transcript, logs, turn, post }
}

test('an ID-less PostToolUse pulls a now handoff through the Python hook only at a fresh main result', async () => {
  const { main, journal, root, transcript, logs, turn } = await waitingForMain()
  journal.write('msg', 'one', 'queued', { kind: 'handoff', attention: { urgency: 'now', at: Date.now() } })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    return Response.json(await main.mainEvent(await req.json()))
  } })
  async function hook(fields: object = {}) {
    const proc = Bun.spawn(['python3', join(import.meta.dir, 'lanes-hooks', 'main-hook.py')], {
      env: { PATH: process.env.PATH, CLAUDE_PID: '123', TELEGRAM_HTTP_PORT: String(server.port), MCP_TOKEN_DIR: root },
      stdin: 'pipe', stdout: 'pipe',
    })
    proc.stdin.write(JSON.stringify({ ...turn, hook_event_name: 'PostToolUse', transcript_path: transcript, tool_name: 'Read',
      tool_input: { options: { range: [1, 2], mode: 'text' }, file_path: '/example' }, tool_response: 'ok', ...fields }))
    proc.stdin.end()
    const text = await new Response(proc.stdout).text()
    expect(await proc.exited).toBe(0)
    return text ? JSON.parse(text).hookSpecificOutput : null
  }
  try {
    const call = { ...toolRow('a'), promptId: undefined, message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'a', name: 'Read', input: { file_path: '/example', options: { mode: 'text', range: [1, 2] } } },
    ] } }
    appendRows(transcript, call)
    await main.mainEvent({ ...turn, event: 'PreToolUse', tool_name: 'Read' })
    appendRows(transcript, resultRow('a'), { type: 'attachment', sessionId: sid })
    expect(await hook()).toMatchObject({ hookEventName: 'PostToolUse', additionalContext: expect.stringContaining('one') })
    expect(journal.get('msg', 'one')).toMatchObject({ state: 'bound', via_pull: true, prompt_id: 'p' })
    expect(logs[0]).toContain('check=main id_field=true')
    journal.write('msg', 'two', 'queued', { kind: 'joey', notif: journal.get('msg', 'one')!.notif })
    expect(await hook()).toBeNull()
    expect(journal.get('msg', 'two')?.state).toBe('queued')
    // Invalid and clipped inputs must never become exact matches for {} or a 3000-character prefix.
    appendRows(transcript, toolRow('b'), resultRow('b'))
    expect(await hook({ tool_input: null })).toBeNull()
    const prefix = 'x'.repeat(3000)
    appendRows(transcript, { ...call, message: { content: [{ type: 'tool_use', name: 'Read', id: 'c', input: { file_path: prefix } }] } }, resultRow('c'))
    expect(await hook({ tool_input: { file_path: prefix + 'y' } })).toBeNull()
    expect(journal.get('msg', 'two')?.state).toBe('queued')
  } finally { server.stop(true) }
})

test('an ID-less PostToolUse cannot use a child, an incomplete pair, a mismatched call or a different hook path', async () => {
  const { env, root, journal, transcript, logs, post } = await waitingForMain()
  const child = join(root, 'child.jsonl')
  let lookups = 0
  env.mailboxForDigest = () => { lookups++; return null }
  const call = toolRow('a'), result = resultRow('a')
  appendRows(child, call, result)
  const blocked = async (rows: object[], extra = {}) => {
    appendRows(transcript, ...rows)
    expect((await post(undefined, { tool_input: {}, ...extra })).additionalContext).toBeUndefined()
    expect(journal.get('msg', 'one')?.state).toBe('queued')
  }
  for (const fields of [{ isSidechain: true }, { agentId: 'child' }, { querySource: 'agent' }, { sessionId: 'other' }, { promptId: 'other' }]) {
    await blocked([{ ...call, ...fields }, result])
    await blocked([call, { ...result, ...fields }])
  }
  for (const extra of [{ has_agent_id: true }, { has_agent_type: true }, { transcript_path: child },
    { tool_name: 'Bash' }, { tool_input: { file_path: 'different' } }, { tool_use_id: 'wrong' }]) {
    await blocked([call, result], extra)
  }
  await blocked([call])
  expect(logs.at(-1)).toContain('check=missing_result')
  await blocked([result, call])
  await blocked([call, resultRow('other')])
  await blocked([call, result, { ...call, message: { content: [{ type: 'tool_use', id: 'later', name: 'Bash', input: {} }] } }])
  expect(lookups).toBe(0)
  appendRows(transcript, toolRow('fresh'), resultRow('fresh'))
  expect((await post(undefined, { tool_input: {} })).additionalContext).toContain('one')
})

test('an ID-less PostToolUse blocks ambiguous main calls and leaves the handoff for Stop', async () => {
  const { main, journal, transcript, logs, turn, post } = await waitingForMain()
  appendRows(transcript, toolRow('first'), toolRow('second'), resultRow('first'), resultRow('second'))
  expect((await post(undefined, { tool_input: {} })).additionalContext).toBeUndefined()
  expect(logs[0]).toContain('check=ambiguous')
  expect(journal.get('msg', 'one')?.state).toBe('queued')
  expect((await main.mainEvent({ ...turn, event: 'Stop', phase: 'check' })).block).toContain('one')
})

test('an old hook cannot reuse a main call seen with an empty queue, or a partial transcript', async () => {
  const { main, env, submit, journal, transcript, notif } = fixture()
  const logs: string[] = []
  env.log = (_, text) => { if (text.startsWith('lanes: pull ')) logs.push(text) }
  await submit()
  const post = () => main.mainEvent({ event: 'PostToolUse', pid: 123, session_id: sid, prompt_id: 'p',
    transcript_path: transcript, tool_name: 'Read', tool_input: {} })
  appendRows(transcript, toolRow('old'), resultRow('old'))
  await post()
  journal.write('msg', 'one', 'queued', { kind: 'joey', via: 'tg', notif })
  expect((await post()).additionalContext).toBeUndefined()
  appendRows(transcript, toolRow('b'), resultRow('b'))
  appendFileSync(transcript, JSON.stringify(toolRow('c')))
  expect((await post()).additionalContext).toBeUndefined()
  appendFileSync(transcript, '\n')
  appendRows(transcript, { padding: 'x'.repeat(1024 * 1024) }, toolRow('d'), resultRow('d'))
  expect((await post()).additionalContext).toBeUndefined()
  expect(journal.get('msg', 'one')?.state).toBe('queued')
  appendRows(transcript, toolRow('fresh'), resultRow('fresh'))
  expect((await post()).additionalContext).toContain('one')
  expect(logs.at(-1)).toContain('check=main id_field=false')
})

test('PostToolUse without agent_id and with the main prompt cannot pull a message into a background agent', async () => {
  const { main, env, journal, root, transcript, logs, turn, post } = await waitingForMain()
  const child = join(root, 'child.jsonl'), id = 'toolu_0123456789'
  writeFileSync(transcript, JSON.stringify(toolRow('toolu_012345other')) + '\n')
  writeFileSync(child, JSON.stringify({ ...toolRow(id), isSidechain: true }) + '\n')
  let lookups = 0
  env.mailboxForDigest = () => { lookups++; return null }
  expect((await post(id, { has_agent_type: true })).additionalContext).toBeUndefined()
  await main.mainEvent({ ...turn, event: 'PreToolUse', transcript_path: child })
  expect((await post(id, { transcript_path: child })).additionalContext).toBeUndefined()
  expect(main.currentGen()?.transcript_path).toBe(transcript)
  expect(journal.get('msg', 'one')?.state).toBe('queued')
  expect(lookups).toBe(0)
  expect(logs).toHaveLength(2)
  expect(logs[0]).toContain('BLOCKED event=PostToolUse tool_use_id=toolu_012345 agent_id=false agent_type=true check=not_found')
  expect(logs.join(' ')).not.toContain(id)
  expect((await post('toolu_012345other')).additionalContext).toContain('one')
  expect(journal.get('msg', 'one')).toMatchObject({ state: 'bound', prompt_id: 'p', via_pull: true })
})

test('PostToolUse pulls once at a main assistant tool_use, even with a large intervening tool result', async () => {
  const { journal, transcript, logs, post } = await waitingForMain()
  const id = 'toolu_123456main'
  writeFileSync(transcript, [toolRow(id), { type: 'user', message: { content: 'x'.repeat(300_000) } }].map(r => JSON.stringify(r) + '\n').join(''))
  expect((await post(id)).additionalContext).toContain('one')
  expect(journal.get('msg', 'one')).toMatchObject({ state: 'bound', via_pull: true, prompt_id: 'p' })
  expect(logs).toHaveLength(1)
  expect(logs[0]).toContain('event=PostToolUse tool_use_id=toolu_123456 agent_id=false agent_type=false check=main')
  expect((await post(id)).additionalContext).toBeUndefined()
})

test('PostToolUse with an unreadable transcript leaves the message for Stop', async () => {
  const { main, journal, logs, turn, post } = await waitingForMain()
  expect((await post('toolu_missing')).additionalContext).toBeUndefined()
  expect(journal.get('msg', 'one')?.state).toBe('queued')
  expect(logs[0]).toContain('BLOCKED event=PostToolUse')
  expect(logs[0]).toContain('check=unreadable')
  expect((await main.mainEvent({ ...turn, event: 'Stop', phase: 'check' })).block).toContain('one')
  expect(journal.get('msg', 'one')).toMatchObject({ state: 'bound', via_pull: true })
  expect(logs).toHaveLength(2)
  expect(logs[1]).toContain('event=Stop tool_use_id=- agent_id=false agent_type=false check=not_required')
})

test('PostToolUse cannot register its own proof when it is the first hook after a missed SessionStart', async () => {
  const { main, env, journal, notif, root } = fixture()
  await main.mainEvent({ event: 'SessionEnd', pid: 123, session_id: sid })
  env.memberState = () => 'busy'
  const logs: string[] = []
  env.log = (_, text) => logs.push(text)
  journal.write('msg', 'one', 'queued', { kind: 'joey', via: 'tg', notif })
  const call = mainToolUse(join(root, 'unregistered.jsonl'))
  const reply = await main.mainEvent({ event: 'PostToolUse', pid: 123, session_id: sid, prompt_id: 'p', ...call })
  expect(reply.additionalContext).toBeUndefined()
  expect(main.currentGen()?.transcript_path).toBeFalsy()
  expect(journal.get('msg', 'one')?.state).toBe('queued')
  expect(logs.some(line => line.includes('BLOCKED event=PostToolUse') && line.includes('check=no_transcript'))).toBe(true)
})

test('PostToolUse requires a complete main tool_use within the bounded tail, never a textual match', async () => {
  const { journal, transcript, logs, post } = await waitingForMain()
  const id = 'toolu_234567child', row = toolRow(id)
  const decoys = [row, { padding: 'x'.repeat(2 * 1024 * 1024) }, { ...row, isSidechain: true }, { ...row, agentId: 'child' },
    { ...row, sessionId: 'another' }, { ...row, promptId: 'another' }, { ...row, message: { ...row.message, role: 'user' } },
    { ...row, type: 'user' }, { ...row, message: { role: 'assistant', content: [
      { type: 'text', text: id }, { type: 'tool_result', tool_use_id: id }, { type: 'tool_use', id: 'different', input: { id } },
    ] } }]
  writeFileSync(transcript, decoys.map(r => JSON.stringify(r) + '\n').join('') + JSON.stringify(row))
  expect((await post(id)).additionalContext).toBeUndefined()
  appendFileSync(transcript, '\n')
  expect((await post()).additionalContext).toBeUndefined()
  expect((await post(id, { sub: true, has_agent_id: true })).additionalContext).toBeUndefined()
  expect(journal.get('msg', 'one')?.state).toBe('queued')
  expect(logs[1]).toContain('check=missing_id')
  expect(logs[2]).toContain('agent_id=true agent_type=false check=subagent')
  expect((await post(id)).additionalContext).toContain('one')
})

test('review3 6 an unavailable stream records no wake, publishes no offer and can retry', async () => {
  const {main,env,journal,notif} = fixture()
  const seen:string[] = []
  journal.observe(r=>{ if (r.state==='offered') seen.push(r.id) })
  journal.write('msg','one','queued',{kind:'handoff',via:'tg',notif})
  let available=false
  env.offer = async()=>available
  await main.pump()
  expect(journal.get('msg','one')?.state).toBe('queued')
  expect(journal.handoffWakes(0)).toEqual([])
  expect(main.handoffWakes().hour).toBe(0)
  expect(seen).toEqual([])
  available=true
  await main.pump()
  expect(seen).toEqual(['one'])
  expect(main.handoffWakes().hour).toBe(1)
})

test('review3 6 a prompt receipt inside offer cannot be overwritten by its completion', async () => {
  const {main,env,submit,journal,notif} = fixture()
  journal.write('msg','one','queued',{kind:'handoff',via:'tg',notif})
  env.offer = async()=>{ await submit(); return true }
  await main.pump()
  expect(journal.get('msg','one')).toMatchObject({state:'bound',prompt_id:'p'})
  expect(main.handoffWakes().hour).toBe(1)
  expect(journal.handoffWakes(0)).toHaveLength(1)
})

const item = [{kind:'message',onsen_item_id:'i'}]
function claimFixture(root:string, age=0) {
  const path = join(root,'claims.json'), attempts:string[] = []
  writeFileSync(path,JSON.stringify({claims:{i:{claim_id:'c',taken_at:new Date(Date.now()-age).toISOString()}}}))
  const reopen = () => new Claims(path,{cfg:{agent:'me'},unreceiptedMainCalls:()=>[],hasItemReports:()=>false,recordItemReport(line:any) {
    attempts.push(line.body.outcome)
    return !age || attempts.length > 1
  }} as any,quiet,quiet)
  const claims = reopen()
  const receiver = {mode:{active:true},claims,bind(refs:any[],session:string,turn:string,sid:string) {
    for (const ref of refs) claims.bind(ref.onsen_item_id,session,turn,sid)
  }}
  return {receiver,claims,attempts,reopen}
}

test('review4 5 a rejected in_session at 19.9 s cannot leave a bound item with not_taken', async () => {
  const {main,env,submit,gen,root,journal,notif} = fixture()
  const {receiver,claims,attempts} = claimFixture(root,19_900)
  env.itemReceiver = ()=>receiver as any
  journal.write('msg','one','offered',{gen:gen.id,notif,kind:'peer',via:'tg',onsen_items:item})
  claims.start()
  await expect(submit()).rejects.toThrow('spool')
  await Bun.sleep(160)
  await main.pump()
  expect(attempts).toEqual(['in_session','not_taken'])
  expect(claims.owns('i')).toBe(false)
  expect(main.turnWork(gen,'p').items).toHaveLength(0)
  expect(journal.get('msg','one')?.state).not.toBe('bound')
})

test('review4 4 rejected pull wake rolls back bound and the next hook delivers the content once', async () => {
  const {main,env,submit,db,journal,file,notif,transcript} = fixture()
  await submit()
  journal.write('msg','one','queued',{kind:'joey',via:'tg',notif})
  db.exec("CREATE TRIGGER reject BEFORE INSERT ON transitions WHEN NEW.rec='wake' BEGIN SELECT RAISE(ABORT,'reject'); END")
  const hook = {event:'PostToolUse',pid:123,session_id:sid,prompt_id:'p',tool_name:'Read',...mainToolUse(transcript)}
  await expect(main.mainEvent(hook)).rejects.toThrow('reject')
  await main.stop()
  journal.close()
  { using repair = openState(file); repair.exec('DROP TRIGGER reject') }
  const boot = new Journal(file), restarted = createMain({...env,journal:boot})
  try {
    boot.load()
    restarted.initMain()
    expect(boot.get('msg','one')?.state).toBe('queued')
    expect((await restarted.mainEvent(hook)).additionalContext).toContain('one')
    expect((await restarted.mainEvent(hook)).additionalContext).toBeUndefined()
    await restarted.mainEvent({...hook,event:'Stop',phase:'final'})
    expect(boot.get('msg','one')).toMatchObject({state:'done',received:'stop'})
  } finally { await restarted.stop(); boot.close() }
})

for (const task of [false,true]) test(task ? 'review4 8 kill after the first task receipt cannot repeat the stream'
  : 'review4 1 kill before stream output leaves the take handoff queued for real delivery', async () => {
  const {main,env,file,journal,offers,notif} = fixture()
  journal.write('msg','one','queued',{kind:'handoff',via:'tg',notif,...(task && {task_checks:[['t','when']]})})
  await main.stop()
  journal.close()
  const child = Bun.spawnSync([process.execPath,'--no-env-file','-e',`
    import {createMain} from './lanes-main.ts'
    import {Journal} from './lanes-state.ts'
    const journal = new Journal(process.argv[1]), task = process.argv[2]==='true'
    journal.load()
    const kill = () => process.kill(process.pid,'SIGKILL')
    const main = createMain({journal,agent:'me',info:()=>null,memberState:()=> 'idle',log:()=>{},
      takingItems:()=>!task,streamOpen:()=>true,pidAlive:()=>true,done:()=>{},taskChecks:{idle:()=>true},
      offer:async n=>{
        if (!task) kill()
        require('fs').writeSync(1,n.params.meta.did)
        return true
      }})
    main.initMain()
    journal.observe(r=>{ if (task && r.rec==='msg' && ['offered','done'].includes(r.state)) kill() })
    await main.pump()
  `,file,String(task)],{cwd:import.meta.dir})
  expect(child.signalCode,child.stderr.toString()).toBe('SIGKILL')
  expect(child.stdout.toString()).toBe(task?'one':'')
  const boot = new Journal(file), restarted = createMain({...env,journal:boot,takingItems:()=>!task,taskChecks:{idle:()=>true,scan:quiet}})
  try {
    boot.load()
    restarted.initMain()
    expect(boot.get('msg','one')?.state).toBe(task?'done':'queued')
    for (const delay of [0,10_000,30_000,86_400_000]) await restarted.tick(Date.now()+delay)
    expect(offers).toEqual(task?[]:['one'])
    if (task) expect(boot.get('msg','one')?.reason).toBe('task_check_delivered')
    else {
      await restarted.mainEvent({event:'UserPromptSubmit',pid:123,session_id:sid,prompt_id:'manual'})
      await restarted.mainEvent({event:'Stop',pid:123,session_id:sid,prompt_id:'manual',phase:'final'})
      expect(boot.get('msg','one')?.state).toBe('done')
    }
  } finally { await restarted.stop(); boot.close() }
})

for (const state of ['bound','offered','wake']) test('review3 '+(state==='bound'?'5':'6')+
  ' reject '+state+' after the external effect disables the router and alerts once', async () => {
  const root = mkdtempSync(join(tmpdir(),'receipt-')), alerts:string[] = [], offers:string[] = []
  const enabled = process.env.GENESIS_LANES
  process.env.GENESIS_LANES = '1'
  const L = await import('./lanes.ts?receipt-'+state) as typeof import('./lanes.ts')
  if (enabled==null) delete process.env.GENESIS_LANES
  else process.env.GENESIS_LANES = enabled
  L.lanesInit({role:'tg',agent:'me',stateDir:root,workspaceDir:root,transcriptDir:root,log:quiet,
    stateAlert:(m:string)=>alerts.push(m),streamOpen:()=>true,mainStatus:()=>({state:'idle'}),
    notifySession:async (_:string,n:any)=>{offers.push(n.params.meta.did.split(',')[0]);return true}} as any)
  const j = L.__journal(), main = L.__main(), db = j['store']!.db
  try {
    expect(L.LANES_ON).toBe(true)
    L.__setMainConnected('session')
    await main.mainEvent({event:'Stop',pid:process.pid})
    await Bun.sleep(0)
    const gen = main.currentGen()!, notif = {method:'notifications/claude/channel',params:{content:'one',meta:{}}}
    db.exec(`CREATE TRIGGER reject BEFORE INSERT ON transitions WHEN NEW.state='${state}' BEGIN SELECT RAISE(ABORT,'reject'); END`)
    if (state==='bound') {
      const {receiver,attempts,reopen} = claimFixture(root)
      L.useItemReceiver(receiver as any)
      j.write('msg','one','offered',{gen:gen.id,notif,kind:'peer',via:'tg',onsen_items:item})
      await expect(main.mainEvent({event:'UserPromptSubmit',pid:process.pid,prompt_id:'p',dids:['one']})).rejects.toThrow('reject')
      expect(attempts).toEqual(['in_session'])
      expect(reopen().inSession('i')).toBe(true)
    } else {
      j.write('event','e','open',{obligations:[{kind:'main',state:'open',item:'one'}]})
      j.write('msg','one','queued',{event:'e',kind:'handoff',via:'tg',notif})
      await main.pump()
    }
    await Bun.sleep(0)
    expect(L.lanesHealth()).toMatchObject({lanes_on:false,lanes_state:'failed'})
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain('reject')
    await main.pump()
    expect(offers).toEqual(state==='bound'?[]:['one'])
    if (state==='offered') expect(main.handoffWakes().hour).toBe(0)
    using reader = openState(j.path,true)
    expect(reader.query("SELECT state FROM rows WHERE rec='msg' AND id='one'").get()).toEqual({state:state==='offered'?'queued':'offered'})
  } finally {
    L.useItemReceiver(undefined)
    await L.stopLanes()
    rmSync(root,{recursive:true,force:true})
  }
})

for (const busy of [true,false]) test('review5 5 hook never replays a failed pull, busy='+busy, async () => {
  const {main,env,submit,db,root,journal,notif,transcript} = fixture()
  await submit()
  const {receiver,attempts} = claimFixture(root), failures:unknown[] = []
  env.itemReceiver = ()=>({...receiver,receive:async()=>({given:new Set(['i'])})} as any)
  env.deliveryFailure = e=>failures.push(e)
  journal.write('msg','one','queued',{kind:'joey',via:'tg',notif,onsen_items:[{kind:'control',onsen_item_id:'i'}]})
  const hook = {event:'PostToolUse',pid:123,session_id:sid,prompt_id:'p',tool_name:'Read',...mainToolUse(transcript)}
  if (busy) {
    const store = journal['store']!, original = store.writePull.bind(store)
    let first = true
    store.writePull = (...args)=>{
      if (first) { first=false; throw Object.assign(Error('busy'),{errno:5}) }
      return original(...args)
    }
    await expect(main.mainEvent(hook)).rejects.toThrow('busy')
    expect(journal.failed).toBe(true)
    expect(attempts).toEqual([])
    return
  } else {
    db.exec("CREATE TRIGGER reject BEFORE INSERT ON transitions WHEN NEW.rec='wake' BEGIN SELECT RAISE(ABORT,'reject'); END")
    await expect(main.mainEvent(hook)).rejects.toThrow('reject')
    expect(journal.get('msg','one')?.state).toBe('queued')
    expect(failures).toHaveLength(1)
  }
  expect(attempts).toEqual(['in_session'])
})

for (const kind of ['handoff','task','resume','resume-reject']) test('review5 '+(kind.startsWith('resume')?7:3)+' stop after a successful '+kind+' stream loses its receipt', async () => {
  const {main,env,file,db,journal:j,notif,gen} = fixture()
  const alerts:string[] = [], offers:string[] = []
  j.onStateError(e=>alerts.push(String(e)))
  using other = new Database(file,{readwrite:true,create:false})
  const reject = kind==='resume-reject'
  if (reject) db.exec(`CREATE TRIGGER reject BEFORE INSERT ON transitions WHEN json_extract(NEW.fields,'$.resume_sent') IS NOT NULL BEGIN SELECT RAISE(ABORT,'reject'); END`)
  if (kind==='task') env.taskChecks = {idle:()=>true,scan:quiet}
  if (kind.startsWith('resume')) j.write('main',gen.id,'idle',{cut_turn:{at:Date.now()-5000,why:'overloaded'}})
  else j.write('msg','one','queued',{kind:'handoff',via:'tg',notif,...(kind==='task' && {task_checks:[['t','when']]})})
  env.offer = async n=>{
    offers.push(String(n.params.content))
    if (!reject) other.exec('BEGIN IMMEDIATE')
    return true
  }
  const start = performance.now()
  await main.tick()
  const elapsed = performance.now()-start
  if (!reject && other.inTransaction) other.exec('ROLLBACK')
  await main.tick()
  expect(offers).toHaveLength(1)
  expect(j.failed).toBe(true)
  expect(alerts).toHaveLength(1)
  expect(alerts[0]).toContain(reject?'reject':'external writer')
  expect(main.handoffWakes().hour).toBe(0)
  if (!reject) expect(elapsed).toBeGreaterThanOrEqual(4900)
  expect(elapsed).toBeLessThan(reject ? 1000 : 7000)
},30000)

test('review5 6 a rejected prompt receipt freezes even an offer already in flight', async () => {
  const root = mkdtempSync(join(tmpdir(),'in-flight-')), alerts:string[] = []
  const enabled = process.env.GENESIS_LANES
  process.env.GENESIS_LANES = '1'
  const L = await import('./lanes.ts?in-flight') as typeof import('./lanes.ts')
  if (enabled==null) delete process.env.GENESIS_LANES
  else process.env.GENESIS_LANES = enabled
  const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<boolean>()
  L.lanesInit({role:'tg',agent:'me',stateDir:root,workspaceDir:root,transcriptDir:root,log:quiet,
    stateAlert:(m:string)=>alerts.push(m),streamOpen:()=>true,mainStatus:()=>({state:'idle'}),
    notifySession:()=>{entered.resolve();return gate.promise}} as any)
  const j = L.__journal(), main = L.__main(), db = j['store']!.db
  try {
    L.__setMainConnected('session')
    await main.mainEvent({event:'Stop',pid:process.pid})
    await Bun.sleep(0)
    const notif = {method:'notifications/claude/channel',params:{content:'one',meta:{}}}
    j.write('event','e','open',{obligations:[{kind:'main',state:'open',item:'one'}]})
    j.write('msg','one','queued',{event:'e',kind:'joey',via:'tg',notif})
    db.exec("CREATE TRIGGER reject BEFORE INSERT ON transitions WHEN NEW.state='bound' BEGIN SELECT RAISE(ABORT,'reject'); END")
    const flight = main.pump()
    await entered.promise
    await expect(main.mainEvent({event:'UserPromptSubmit',pid:process.pid,prompt_id:'p',dids:['one']})).rejects.toThrow('reject')
    using reader = openState(j.path,true)
    const seq = ()=>reader.query('SELECT max(seq) n FROM transitions').get()
    const atFailure = seq()
    expect(L.lanesHealth()).toMatchObject({lanes_on:false,lanes_state:'failed'})
    expect(alerts).toHaveLength(1)
    gate.resolve(true)
    await flight
    expect(seq()).toEqual(atFailure)
    expect(j.failed).toBe(true)
    expect(()=>j.write('msg','late','queued')).toThrow()
  } finally {
    gate.resolve(true)
    await L.stopLanes()
    rmSync(root,{recursive:true,force:true})
  }
})

for (const grouped of [false,true]) test('review5 2 preliminary Stop spool rejection cannot complete undelivered Items, grouped='+grouped, async () => {
  const {root,main,env,journal:j,notif,submit} = fixture()
  await submit()
  const ids = grouped ? ['a','b'] : ['b']
  const path = join(root,'claims.json'), reports:string[] = [], alerts:string[] = []
  writeFileSync(path,JSON.stringify({claims:Object.fromEntries(ids.map(id=>[id,{claim_id:id,taken_at:new Date().toISOString()}]))}))
  const claims = new Claims(path,{cfg:{agent:'me'},unreceiptedMainCalls:()=>[],hasItemReports:()=>false,
    recordItemReport(line:any) {
      reports.push(line.item_id+' '+line.body.outcome)
      return line.item_id!=='b' || line.body.outcome!=='in_session'
    }} as any,quiet,quiet)
  const receiver = new ItemReceiver({active:true,canReceive:true} as any,claims,quiet)
  receiver.receive = async ()=>({given:new Set(ids)} as any)
  env.itemReceiver = ()=>receiver
  j.onStateError(e=>alerts.push(String(e)))
  j.write('msg','one','queued',{kind:'joey',via:'tg',notif,onsen_items:ids.map(id=>({kind:'message',onsen_item_id:id}))})
  const hook = {event:'Stop',pid:123,prompt_id:'p',session_id:sid}
  await expect(main.mainEvent(hook)).rejects.toThrow('spool')
  await main.mainEvent({...hook,phase:'final'})
  claims.statusRecord(sid,'idle',()=>0,0)
  expect(reports).toEqual(ids.map(id=>id+' in_session'))
  expect(claims['rows'].b?.turn).toBeUndefined()
  expect(claims.inSession('b')).toBe(false)
  expect(j.get('msg','one')?.state).toBe('queued')
  expect(j.failed).toBe(grouped)
  expect(alerts).toHaveLength(grouped?1:0)
})

for (const stop of [false,true]) test('review5 5 first hook after clear rolls back with '+(stop?'stop_held':'clear_first'), async ()=>{
  const {main,journal:j,db,notif,transcript} = fixture()
  const base = {pid:123,session_id:'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',prompt_id:'p'}
  await main.mainEvent({...base,event:'SessionStart',source:'clear',transcript_path:transcript})
  await main.mainEvent({...base,event:'UserPromptSubmit'})
  expect(main.currentGen()?.clear_first).toBe(base.session_id)
  j.write('msg','one','queued',{kind:'joey',via:'tg',notif})
  const condition = stop ? "json_extract(NEW.fields,'$.stop_held')=1" : "json_type(NEW.fields,'$.clear_first')='null'"
  db.exec(`CREATE TRIGGER reject BEFORE INSERT ON transitions WHEN NEW.rec='main' AND ${condition} BEGIN SELECT RAISE(ABORT,'reject'); END`)
  const hook = {...base,event:stop?'Stop':'PostToolUse',tool_name:'Read',...(!stop && mainToolUse(transcript))}
  await expect(main.mainEvent(hook)).rejects.toThrow('reject')
  expect(j.get('msg','one')?.state).toBe('queued')
  expect(main.currentGen()?.clear_first).toBe(base.session_id)
  expect(db.query("SELECT count(*) n FROM transitions WHERE rec='wake' AND id='one'").get()).toEqual({n:0})
  db.exec('DROP TRIGGER reject')
  const key = stop ? 'block' : 'additionalContext'
  expect((await main.mainEvent(hook))[key]).toContain('one')
  expect((await main.mainEvent(hook))[key]).toBeUndefined()
  await main.mainEvent({...base,event:'Stop',phase:'final'})
  expect(j.get('msg','one')).toMatchObject({state:'done',received:'stop'})
})

test('review5 11 a Claims callback inside a pull cannot publish a rolled back savepoint', () => {
  const {root,db,journal:j,gen,file} = fixture()
  const {claims} = claimFixture(root)
  j.write('msg','one','queued')
  const version = gen.version, seen:string[] = []
  j.observeLines(line=>seen.push(String(line.rec)+' '+db.inTransaction))
  claims.onPeerClaimsChanged = ()=>{ j.write('main',gen.id,'in_turn',{peer_claims:[]}) }
  const pull = ()=>j.writePull([{id:'one',fields:{gen:gen.id}}],()=>claims.bind('i','main','p',sid),['one'],'p')
  db.exec("CREATE TRIGGER reject BEFORE INSERT ON transitions WHEN NEW.rec='wake' BEGIN SELECT RAISE(ABORT,'reject'); END")
  expect(pull).toThrow('reject')
  using reader = openState(file,true)
  expect(reader.query("SELECT version FROM rows WHERE rec='main'").get()).toEqual({version})
  expect(gen.version).toBe(version)
  expect(gen.peer_claims).toBeUndefined()
  expect(seen).toEqual([])
  db.exec('DROP TRIGGER reject')
  j.writePull([{id:'one',fields:{gen:gen.id}}],claims.onPeerClaimsChanged,['one'],'p')
  expect(seen).toEqual(['msg false','main false','wake false'])
  expect(gen.version).toBe(version+1)
})

test('review5 11 outer rollback discards nested changes, callbacks and counters, including a caught savepoint', () => {
  const {db,journal:j,gen} = fixture()
  const seen:string[] = []
  j.observeLines(l=>seen.push(l.id+' '+db.inTransaction))
  const write = db.transaction(()=>{
    j.write('msg','a','queued')
    try { db.transaction(()=>{j.write('msg','discard','queued'); throw Error('inner')})() } catch {}
    j.write('main',gen.id,'in_turn',{prompt_id:'p'})
    expect(seen).toEqual([])
    expect(j.messageCount).toBe(0)
    expect(gen.state).toBe('idle')
  })
  expect(()=>db.transaction(()=>{write();throw Error('outer')}).immediate()).toThrow('outer')
  expect(j.pending('msg')).toEqual([])
  expect(seen).toEqual([])
  write()
  expect(seen).toEqual(['a false','123 false'])
  expect(j.messageCount).toBe(1)
  expect(gen.state).toBe('in_turn')
})

// Run the real router's ownership query, including the same synchronous
// Claims.save callback that server.ts installs. Only transport is local.
async function peerPull() {
  const root = mkdtempSync(join(tmpdir(),'peer-pull-')), alerts:string[] = [], reports:string[] = []
  const pid = process.pid, base = {pid,session_id:'00000000-0000-4000-8000-000000000001',prompt_id:'p'}
  const spool = {cfg:{agent:'me'},unreceiptedMainCalls:()=>[],hasItemReports:()=>false,checkClaimedCall:async()=>'open',
    recordItemReport(line:any) { reports.push(line.body.outcome); return true }}
  const row = {id:'i',kind:'call',version:1,refs:[],payload:{},call_id:'424',claim:{id:'c',taken_at:new Date().toISOString()}}
  const mode = {active:true,canReceive:true,req:async()=>({status:200,json:{data:{items:[row]}}})}
  const boot = async () => {
    const enabled = process.env.GENESIS_LANES
    process.env.GENESIS_LANES = '1'
    const L = await import('./lanes.ts?peer-pull-'+Math.random()) as typeof import('./lanes.ts')
    if (enabled === undefined) delete process.env.GENESIS_LANES
    else process.env.GENESIS_LANES = enabled
    const claims = new Claims(join(root,'claims.json'),spool as any,quiet,quiet)
    claims.onPeerClaimsChanged = L.journalMainPeerClaims
    L.useItemReceiver(new ItemReceiver(mode as any,claims,quiet))
    L.lanesInit({role:'tg',agent:'me',workspaceDir:root,stateDir:root,transcriptDir:root,log:quiet,
      stateAlert:(m:string)=>alerts.push(m),mainStatus:()=>({state:'idle'}),streamOpen:()=>true} as any)
    const stop = async()=>{claims.stop(); await L.stopLanes()}
    cleanups.unshift(stop)
    return {L,j:L.__journal(),main:L.__main(),claims,stop}
  }
  cleanups.push(async()=>rmSync(root,{recursive:true,force:true}))
  const first = await boot(), {L,j,main} = first
  L.__setMainConnected('stream')
  await main.mainEvent({event:'Stop',pid})
  await main.mainEvent({event:'UserPromptSubmit',...base})
  const onsen_items = [{kind:'call',onsen_item_id:'i',onsen_version:1,from:'peer'}]
  j.write('event','e','open',{from:'peer',btcc_msg_id:'8888',onsen_items,obligations:[{id:'o',kind:'main',state:'open',item:'one'}]})
  j.write('msg','one','queued',{kind:'peer',via:'tg',event:'e',onsen_items,
    notif:{method:'notifications/claude/channel',params:{content:'secret-body',meta:{user:'peer'}}}})
  return {...first,root,boot,alerts,reports,pull:()=>main.mainEvent({event:'Stop',...base})}
}

for (const lost of [false,true]) test('review6 1 restart clears released Call authority, prior release failed='+lost, async()=>{
  const {root,j,claims,reports,boot,pull,stop} = await peerPull()
  expect((await pull()).block).toContain('secret-body')
  expect(claims.owns('i')).toBe(true)
  if (lost) {
    using other = new Database(j.path,{readwrite:true,create:false})
    j['store']!.db.exec('PRAGMA busy_timeout=1')
    other.exec('BEGIN IMMEDIATE')
    expect(()=>claims.report('i','cut')).toThrow()
    other.exec('ROLLBACK')
    expect(j.failed).toBe(true)
  }
  await stop()
  const next = await boot()
  expect(next.L.LANES_ON).toBe(true)
  expect(reports).toEqual(['in_session','cut'])
  expect(next.claims.owns('i')).toBe(false)
  expect(next.main.currentGen()?.peer_claims).toEqual([])
  expect(next.L.savedMainCall('peer','424',new Date().toISOString(),root)).toEqual({reply_to:'424'})
})

test('review6 4 the first committed wake already contains the real peer evidence', async()=>{
  const {j,pull,root} = await peerPull()
  const db = j['store']!.db
  db.exec(`CREATE TRIGGER evidence_first BEFORE INSERT ON transitions WHEN NEW.rec='wake' AND NEW.id='one'
    AND NOT EXISTS (SELECT 1 FROM rows WHERE rec='main' AND json_extract(fields,'$.peer_claims[0].call')='424')
    BEGIN SELECT RAISE(ABORT,'wake without ownership'); END`)
  expect((await pull()).block).toContain('secret-body')
  const wake = db.query("SELECT ts FROM transitions WHERE rec='wake' AND id='one'").get() as {ts:string}
  expect(Journal.peerTurn(j.path,wake.ts,'424',root).lastMain?.peer_claims).toMatchObject([{item:'i',claim:'c',event:'e',call:'424'}])
})

test('review6 4 rejected real peer evidence denies the hook body and rolls back bound and wake', async()=>{
  const {j,pull,alerts,reports} = await peerPull()
  j['store']!.db.exec(`CREATE TRIGGER reject_claim BEFORE INSERT ON transitions
    WHEN json_extract(NEW.fields,'$.peer_claims[0].call')='424' BEGIN SELECT RAISE(ABORT,'reject claim'); END`)
  await expect(pull()).rejects.toThrow('reject claim')
  expect(reports).toEqual(['in_session'])
  expect(j.failed).toBe(true)
  expect(alerts).toHaveLength(1)
  using db = openState(j.path,true)
  expect(db.query("SELECT state FROM rows WHERE rec='msg' AND id='one'").get()).toEqual({state:'queued'})
  expect(db.query("SELECT count(*) AS n FROM transitions WHERE rec='wake' AND id='one'").get()).toEqual({n:0})
})

test('review6 4 optional observer errors are visible, consistency errors latch the Journal', () => {
  const {journal:j} = fixture(), logs:string[] = []
  const original = console.error
  try {
    console.error = (...args)=>{ logs.push(args.join(' ')) }
    j.observe(()=>{ throw Error('row observer') })
    j.observeLines(()=>{ throw Error('line observer') })
    j.write('event','e','open')
    expect(j.failed).toBe(false)
    expect(logs.join(' ')).toContain('row observer')
    expect(logs.join(' ')).toContain('line observer')
    j.observe(()=>{ throw Error('evidence') },'required')
    expect(()=>j.writePull([{id:'one',fields:{}}],quiet,[],'p')).toThrow('evidence')
    expect(j.failed).toBe(true)
  } finally { console.error = original }
})

test('review6 4 a required bound hook cannot fail and still return the body', async () => {
  const {main,env,submit,journal,notif} = fixture()
  await submit()
  journal.write('msg','one','queued',{kind:'joey',via:'tg',notif})
  env.bound = () => { throw Error('rejected obligation') }
  await expect(main.mainEvent({event:'Stop',pid:123,session_id:sid,prompt_id:'p'})).rejects.toThrow('rejected obligation')
  expect(journal.failed).toBe(true)
})

test('review6 4 optional peer delivery observer errors are logged after commit', async () => {
  const {main,env,submit,journal,notif} = fixture()
  const errors:string[] = []
  env.log = (level,message) => { if (level==='error') errors.push(message) }
  env.peerDelivery = () => { throw Error('optional delivery') }
  await submit()
  journal.write('msg','one','queued',{kind:'joey',via:'tg',notif})
  const reply = await main.mainEvent({event:'Stop',pid:123,session_id:sid,prompt_id:'p'})
  expect(reply.block).toContain('one')
  expect(journal.failed).toBe(false)
  expect(errors.join(' ')).toContain('optional delivery')
})

test('review7 1 a disconnected submission after a boot cut cannot acquire the historical Call',async()=>{
  const {root,pull,stop,boot} = await peerPull()
  expect((await pull()).block).toContain('secret-body')
  await stop()
  // Kill the restarting daemon just after Claims saved cut, before initMain
  // selected the generation or could reconcile peer_claims in the Journal.
  const child = Bun.spawnSync([process.execPath,'--no-env-file','-e',`
    import * as L from './lanes.ts'
    import { Claims } from './onsen-claims.ts'
    import { ItemReceiver } from './onsen-receive.ts'
    const root = process.argv[1], quiet=()=>{}
    let cut=false
    const spool = {cfg:{agent:'me'},unreceiptedMainCalls:()=>[],hasItemReports:()=>false,
      recordItemReport(line){cut=line.body.outcome==='cut'; return true}}
    const claims = new Claims(root+'/claims.json',spool,quiet,quiet)
    claims.onPeerClaimsChanged = ()=>{
      L.journalMainPeerClaims()
      if (cut && !claims.owns('i')) process.kill(process.pid,'SIGKILL')
    }
    L.useItemReceiver(new ItemReceiver({active:true,canReceive:true},claims,quiet))
    L.lanesInit({role:'tg',agent:'me',workspaceDir:root,stateDir:root,transcriptDir:root,log:quiet})
    process.exit(2)
  `,root],{cwd:import.meta.dir,env:{...process.env,GENESIS_LANES:'1'}})
  expect(child.signalCode,child.stderr.toString()).toBe('SIGKILL')
  const server = Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response(null,{status:503})})
  const prev = {LANES_TG_PORT:process.env.LANES_TG_PORT,MCP_TOKEN_DIR:process.env.MCP_TOKEN_DIR}
  const submitted = await (async()=>{
    try {
      process.env.LANES_TG_PORT = String(server.port)
      process.env.MCP_TOKEN_DIR = root
      const inbox = await import('./lanes.ts?cut-inbox') as typeof import('./lanes.ts')
      return await inbox.resolveMainCall('peer','424')
    } finally {
      server.stop(true)
      for (const [key,value] of Object.entries(prev)) if (value==null) delete process.env[key]; else process.env[key]=value
    }
  })()
  const at = submitted!.result!.at
  await Bun.sleep(5)
  const next = await boot()
  expect(next.claims.owns('i')).toBe(false)
  expect(next.main.currentGen()?.peer_claims).toEqual([])
  expect(Journal.peerTurn(next.j.path,at,'424').lastMain?.peer_claims).toMatchObject([{call:'424'}])
  const retry = next.L.savedMainCall('peer','424',at,root)
  expect(retry).toEqual({reply_to:'8888'})
})

test('review7 1 a cut Claim cannot spend its free result key before acknowledgement',async()=>{
  const {claims,pull} = await peerPull()
  await pull()
  expect(claims.report('i','cut')).toBe(true)
  expect(claims.owns('i')).toBe(false)
  expect(claims.reservePeerResultKey('i','c')).toBeUndefined()
})

test('review7 1 the same live claim still grants one key and allows a follow-up',async()=>{
  const {L,root,pull} = await peerPull()
  await pull()
  const at = new Date().toISOString()
  expect(L.savedMainCall('peer','424',at,root)).toMatchObject({call:'424',reply_to:'8888',result:{reserved:true}})
  expect(L.savedMainCall('peer','424',at,root)).toEqual({call:'424',reply_to:'8888'})
})
