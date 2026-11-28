// WO-197 defects 1 and 2 (lab 16:38–16:50Z, 1.58.25): real daemons (server.ts, lanes off, control mode on a tmux pane on its own socket dir) against
// the Bot API stand-in and the Onsen stand-in (its Actions too); the pane runs a fake TUI (a menu drawn from a file, Down / Enter / Esc read raw).
//   1  connector: a menu on the pane (/model) is ONE Onsen Action (source menu, the menu's options), no Bot API call (bot_api_refused {}); a press in
//      Onsen (action_control) presses the keys on the pane, then applied. A permission dialog is carried by the permission prompt's own Action: no
//      second one (also when the dialog is drawn before the request comes), no Telegram
//   2  a permission prompt answered on the screen (the duty officer, a person at the TUI): its Action is cancelled once (CONTRACT §6: the screen's
//      question gone, the daemon cancels it); one pressed in Onsen first is applied and never cancelled after; a menu asked about in Onsen that left
//      the screen is cancelled. The same off the connector (ONSEN_ACTIONS on, polling; 1.59.0: a roamer, ROAMER_MODE=1, the only daemon that still
//      polls): its Telegram copies close too; the menu relay's Telegram message as before, and its Action (resolved by the presser when tapped in Telegram)
import { test, expect, beforeAll, afterAll } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawnSync } from 'child_process'
import { startBotApiMock, type BotApiMock } from './test-fixtures/tg-bot-api-mock.ts'
import { startOnsenStandin, type OnsenStandin } from './test-fixtures/onsen-standin.ts'
import { startTgDaemon, freePort, until, sleep, type TgDaemon } from './test-fixtures/tg-daemon.ts'

const JOEY = 1828
const CRED = { c: 'mesh_SCREENMENUconnectorSECRETsecretSEC01', p: 'mesh_SCREENMENUpollingSECRETsecretSECR01' }
const FAKE_TUI = `import { readFileSync, existsSync, appendFileSync, unlinkSync } from 'fs'
const [menuFile, outFile] = process.argv.slice(2)
let menu: any = null, cur = 0
const draw = () => {
  process.stdout.write('\\x1b[2J\\x1b[H')
  if (!menu) { process.stdout.write(' idle\\n'); return }
  process.stdout.write(' ' + menu.title + '\\n\\n')
  menu.options.forEach((o: string, i: number) => process.stdout.write((i === cur ? ' ❯ ' : '   ') + (i + 1) + '. ' + o + '\\n'))
  process.stdout.write('\\n Enter to confirm · Esc to cancel\\n')
}
const close = (rec: any) => { appendFileSync(outFile, JSON.stringify({ id: menu.id, ...rec }) + '\\n'); try { unlinkSync(menuFile) } catch {} menu = null; draw() }
setInterval(() => {
  const has = existsSync(menuFile)
  if (has) { const m = JSON.parse(readFileSync(menuFile, 'utf8')); if (!menu || m.id !== menu.id) { menu = m; cur = 0; draw() } }
  else if (menu) { menu = null; draw() }
}, 100)
process.stdin.setRawMode(true); process.stdin.resume()
process.stdin.on('data', (b: Buffer) => {
  appendFileSync(outFile + '.keys', b)
  const s = b.toString('latin1')
  if (!menu) return
  if (s.includes('\\x1b[B') || s.includes('\\x1bOB')) { cur = Math.min(cur + 1, menu.options.length - 1); draw(); return }
  if (s.includes('\\r') || s.includes('\\n')) { close({ idx: cur, label: menu.options[cur] }); return }
  if (s === '\\x1b') close({ esc: true })
})
draw()
`
type Pane = { name: string; menu: string; out: string }
let root = '', sock = '', apiC: BotApiMock, apiP: BotApiMock, onsen: OnsenStandin, conn: TgDaemon, poll: TgDaemon
const panes: Record<'c' | 'p', Pane> = {} as any
const tmuxEnv = (): Record<string, string> => { const e = { ...process.env, TMUX_TMPDIR: sock } as Record<string, string>; delete e.TMUX; return e }
const tm = (...a: string[]) => spawnSync('tmux', a, { env: tmuxEnv(), encoding: 'utf8' })
const health = (d: TgDaemon) => fetch(`http://127.0.0.1:${d.port}/healthz`).then(r => r.json()) as Promise<any>
const draw = (p: Pane, id: string, title: string, options: string[]) => writeFileSync(p.menu, JSON.stringify({ id, title, options }))
const chosen = (p: Pane): any[] => existsSync(p.out) ? readFileSync(p.out, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
const screen = (p: Pane) => tm('capture-pane', '-t', p.name, '-p').stdout
/** the Action calls the stand-in got from `who` (about one Action, one op) */
const calls = (who: string, id?: string, op?: string) => onsen.acalls.filter(c => c.who === who && c.method === 'POST'
  && (id == null ? c.path === '/v1/actions' : c.path === `/v1/actions/${id}${op ? `/${op}` : ''}`))
const made = (who: string, pred: (a: any) => boolean) => [...onsen.actions.values()].filter(a => a.requested_by === who && pred(a))
const control = async (d: TgDaemon, c: unknown) => (await fetch(`http://127.0.0.1:${d.port}/onsen/action`, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify(c) })).status
const perms: Record<'c' | 'p', any[]> = { c: [], p: [] }
const ask = async (d: TgDaemon, request_id: string, tool = 'Bash', description = 'run ls') =>
  (await d.client()).notification({ method: 'notifications/claude/channel/permission_request', params: { request_id, tool_name: tool, description, input_preview: JSON.stringify({ command: description }) } })
const PERM = ['Yes', "Yes, and don't ask again for ls commands in /tmp/x", 'No']

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'onsen-screen-menu-daemon-'))
  sock = mkdtempSync(join(tmpdir(), 'onsen-screen-menu-tmux-'))
  writeFileSync(join(root, 'fake-tui.ts'), FAKE_TUI)
  for (const k of ['c', 'p'] as const) {
    panes[k] = { name: `scrmenu-${k}-${process.pid}`, menu: join(root, `menu-${k}.json`), out: join(root, `chosen-${k}.jsonl`) }
    const r = tm('new-session', '-d', '-s', panes[k].name, '-x', '120', '-y', '24', process.execPath, join(root, 'fake-tui.ts'), panes[k].menu, panes[k].out)
    if (r.status !== 0) throw new Error(`tmux: ${r.stderr}`)
  }
  onsen = startOnsenStandin({ [CRED.c]: 'c', [CRED.p]: 'p' }, await freePort())
  onsen.st.version.c = '0.35.3'; onsen.st.version.p = '0.35.3'
  writeFileSync(join(root, 'cred-c'), CRED.c + '\n'); writeFileSync(join(root, 'cred-p'), CRED.p + '\n')
  apiC = startBotApiMock({}, { pollHoldMs: 200 }); apiP = startBotApiMock({}, { pollHoldMs: 200 })
  const env = { GENESIS_LANES: '0', ONSEN_BASE: `http://127.0.0.1:${onsen.port}/api/onsen`, ONSEN_PEER_LOOKUP: '0', ONSEN_CLAUDE_BIN: '/nonexistent/claude',
    TMUX_TMPDIR: sock, STARTUP_PICKER_POLL_MS: '400' }
  const reg = join(root, 'sessions'), mainSid = '29ee1714-11bb-4026-b32c-9c13baa02fdd'
  mkdirSync(reg)
  const [id, pid] = tm('display-message','-p','-t',panes.c.name,'#{pane_id} #{pane_pid}').stdout.trim().split(' ')
  writeFileSync(join(reg, pid+'.json'), JSON.stringify({pid:Number(pid), sessionId:mainSid,
    cwd:join(root,'c','ws'), kind:'interactive', status:'idle', procStart:'fixture', tmux:panes.c.name+':'+id}))
  ;[conn, poll] = await Promise.all([
    startTgDaemon(apiC, join(root, 'c'), JOEY, { ...env, ONSEN_SESSIONS_DIR:reg, TELEGRAM_BOT_TOKEN: '', ONSEN_BRIDGE: 'adam', ONSEN_OWNER: 'joey', ONSEN_CREDENTIAL_FILE: join(root, 'cred-c'), CHANNEL_BOT_TMUX_SESSION: panes.c.name },
      h => h?.ok === true),
    startTgDaemon(apiP, join(root, 'p'), JOEY, { ...env, ROAMER_MODE: '1', ONSEN_CREDENTIAL_FILE: join(root, 'cred-p'), CHANNEL_BOT_TMUX_SESSION: panes.p.name }),
  ])
  for (const k of ['c', 'p'] as const) {
    const c = await (k === 'c' ? conn : poll).client()
    c.fallbackNotificationHandler = async n => { if (n.method === 'notifications/claude/channel/permission') perms[k].push(n.params) }
  }
}, 60000)
afterAll(async () => { await Promise.all([conn?.stop(), poll?.stop()]); apiC?.stop(); apiP?.stop(); onsen?.stop(); tm('kill-server'); try { rmSync(sock, { recursive: true }) } catch {} })

test('1a connector: a menu on the pane (/model) is one Onsen Action with its options; no Bot API call; a press in Onsen presses the keys on the pane, then applied', async () => {
  draw(panes.c, 'm1', 'Select model', ['Default (recommended)', 'Opus', 'Haiku'])
  expect(await until(() => made('c', a => a.source === 'menu').length === 1, 10000)).toBe(true)
  const a = made('c', x => x.source === 'menu')[0]!
  expect(a.options).toEqual([{ id: '1', label: 'Default (recommended)' }, { id: '2', label: 'Opus' }, { id: '3', label: 'Haiku' }])
  expect(a).toMatchObject({ session_id: 'main', assignees: ['joey'], state: 'open' })
  expect(a.summary).toContain(panes.c.name)
  await sleep(1500)
  expect(made('c', x => x.source === 'menu')).toHaveLength(1)                  // one per menu, not one per look
  expect(apiC.calls).toEqual([]); expect(apiC.polls).toEqual([])
  expect((await health(conn)).connector.bot_api_refused).toEqual({})
  expect(conn.log()).not.toContain('sendTextWithMaybeKeyboard failed')
  const split = tm('split-window', '-h', '-t', panes.c.name, '-P', '-F', '#{pane_id}', 'cat').stdout.trim()
  try {
    tm('send-keys', '-t', split, '-l', 'draft-in-focused-split')
    expect(await control(conn, onsen.press(a.id, '2'))).toBe(202)
    expect(await until(() => chosen(panes.c).some(x => x.id === 'm1'), 10000)).toBe(true)
    expect(tm('capture-pane','-p','-t',split).stdout.trim()).toBe('draft-in-focused-split')
  } finally { tm('kill-pane', '-t', split) }
  expect(chosen(panes.c).find(x => x.id === 'm1')).toEqual({ id: 'm1', idx: 1, label: 'Opus' })   // Down once, Enter: as a Telegram tap on 「2. Opus」
  expect(await until(() => calls('c', a.id, 'applied').length === 1, 8000)).toBe(true)
  await sleep(1500)                                                                // the menu left the screen: an applied Action is not cancelled
  expect(calls('c', a.id, 'cancel')).toHaveLength(0)
  expect(onsen.actions.get(a.id)).toMatchObject({ state: 'resolved', selected_option_id: '2' })
  expect(apiC.calls).toEqual([])
  expect((await health(conn)).connector.bot_api_refused).toEqual({})
}, 40000)

test('1b connector: a permission dialog is the permission prompt\'s own Action (drawn before the request came, within the grace): exactly one Action, no menu Action, no Telegram', async () => {
  const before = onsen.actions.size
  draw(panes.c, 'p1', 'Bash command', PERM)
  await sleep(500)
  await ask(conn, 'qwert', 'Bash', 'ls /tmp/x')
  expect(await until(() => made('c', a => a.source === 'permission' && a.summary === 'Bash：ls /tmp/x').length === 1, 8000)).toBe(true)
  await sleep(3500)                                                                // past the grace and several looks
  const mine = [...onsen.actions.values()].slice(before)
  expect(mine.map(a => a.source)).toEqual(['permission'])
  expect(conn.log()).toMatch(/is the permission prompt.*its own Action carries it/)
  expect(apiC.calls).toEqual([])
  expect((await health(conn)).connector.bot_api_refused).toEqual({})
}, 30000)

test('2a connector: that prompt answered on the screen (Enter, as the duty officer presses it): its Action is cancelled once, with the reason; nothing pressed from here', async () => {
  const a = made('c', x => x.summary === 'Bash：ls /tmp/x')[0]!
  tm('send-keys', '-t', panes.c.name, 'Enter')
  expect(await until(() => chosen(panes.c).some(x => x.id === 'p1'), 5000)).toBe(true)
  expect(await until(() => calls('c', a.id, 'cancel').length === 1, 8000)).toBe(true)
  expect(calls('c', a.id, 'cancel')[0]!.body).toEqual({ expected_version: 1, reason: expect.stringContaining('畫面上已經沒有這個詢問'), note: expect.stringContaining('畫面上已經沒有這個詢問') })
  expect(onsen.actions.get(a.id).state).toBe('cancelled')
  await sleep(2000)
  expect(calls('c', a.id, 'cancel')).toHaveLength(1)                              // once
  expect(calls('c', a.id, 'resolve')).toHaveLength(0)
  expect(perms.c).toHaveLength(0)                                                  // Claude Code was not answered through the channel
  expect(conn.log()).toContain('permission qwert (Bash): not on the main\'s screen any more')
  expect(apiC.calls).toEqual([])
}, 30000)

test('2b connector: a prompt pressed in Onsen first: Claude Code answered, applied; its dialog leaving the screen after does not cancel it', async () => {
  await ask(conn, 'asdfg', 'Bash', 'rm build.log')
  draw(panes.c, 'p2', 'Bash command', ['Yes', "Yes, and don't ask again for rm commands", 'No'])
  expect(await until(() => made('c', a => a.summary === 'Bash：rm build.log').length === 1, 8000)).toBe(true)
  const a = made('c', x => x.summary === 'Bash：rm build.log')[0]!
  await sleep(1000)
  expect(await control(conn, onsen.press(a.id, 'allow'))).toBe(202)
  expect(await until(() => perms.c.some(p => p.request_id === 'asdfg'), 8000)).toBe(true)
  expect(perms.c.find(p => p.request_id === 'asdfg')).toEqual({ request_id: 'asdfg', behavior: 'allow' })
  expect(await until(() => calls('c', a.id, 'applied').length === 1, 8000)).toBe(true)
  rmSync(panes.c.menu)                                                             // Claude Code took the answer: the dialog goes
  expect(await until(() => !screen(panes.c).includes('rm commands'), 5000)).toBe(true)
  await sleep(2500)
  expect(calls('c', a.id, 'cancel')).toHaveLength(0)
  expect(onsen.actions.get(a.id)).toMatchObject({ state: 'resolved', selected_option_id: 'allow' })
  expect(made('c', x => x.source === 'menu' && x.created_at >= a.created_at)).toHaveLength(0)
}, 30000)

test('2c connector: a menu asked about in Onsen that left the screen (Esc on the TUI): its Action is cancelled once', async () => {
  draw(panes.c, 'm2', 'Select effort', ['Low', 'Medium', 'High'])
  expect(await until(() => made('c', a => a.source === 'menu' && a.options?.[2]?.label === 'High').length === 1, 10000)).toBe(true)
  const a = made('c', x => x.source === 'menu' && x.options?.[2]?.label === 'High')[0]!
  tm('send-keys', '-t', panes.c.name, 'Escape')
  expect(await until(() => chosen(panes.c).some(x => x.id === 'm2' && x.esc), 5000)).toBe(true)
  expect(await until(() => calls('c', a.id, 'cancel').length === 1, 8000)).toBe(true)
  expect(calls('c', a.id, 'cancel')[0]!.body.reason).toContain('請從目前的選單重新選擇')
  await sleep(1500)
  expect(calls('c', a.id, 'cancel')).toHaveLength(1)
  expect(apiC.calls).toEqual([])
  expect((await health(conn)).connector.bot_api_refused).toEqual({})
}, 30000)

test('2d off the connector (polling, ONSEN_ACTIONS on): a prompt answered on the screen: its Action cancelled once, its Telegram copies closed; the dialog\'s relay message as before, no second Action', async () => {
  await ask(poll, 'zxcvb', 'Bash', 'make test')
  expect(await until(() => made('p', a => a.summary === 'Bash：make test').length === 1 && apiP.of('sendMessage').some(c => c.body.text === '🔐 Permission: Bash'), 8000)).toBe(true)
  const a = made('p', x => x.summary === 'Bash：make test')[0]!
  draw(panes.p, 'p3', 'Bash command', ['Yes', "Yes, and don't ask again for make commands", 'No'])
  expect(await until(() => apiP.of('sendMessage').some(c => String(c.body.text).includes('claude 停在一個選單')), 8000)).toBe(true)   // Telegram as before
  await sleep(3000)
  expect(made('p', x => x.source === 'menu')).toHaveLength(0)                      // carried by the prompt's own Action
  const e0 = apiP.of('editMessageText').length
  tm('send-keys', '-t', panes.p.name, 'Enter')
  expect(await until(() => calls('p', a.id, 'cancel').length === 1, 8000)).toBe(true)
  expect(await until(() => apiP.of('editMessageText').slice(e0).some(e => String(e.body.text).startsWith('🔐 Permission: Bash\n\n— 不用按了：畫面上已經沒有這個詢問')), 5000)).toBe(true)
  await sleep(1500)
  expect(calls('p', a.id, 'cancel')).toHaveLength(1)
}, 30000)

test('2e off the connector: a menu: Telegram as before and its Action; a tap in Telegram presses it and resolves the Action by the presser, then applied', async () => {
  draw(panes.p, 'm3', 'Resume', ['Resume from summary', 'Resume full session', "Don't ask me again"])
  expect(await until(() => made('p', a => a.source === 'menu').length === 1, 10000)).toBe(true)
  const a = made('p', x => x.source === 'menu')[0]!
  const sent = apiP.of('sendMessage').filter(c => c.body.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith('spick:'))
  expect(sent.length).toBeGreaterThanOrEqual(1)
  const kb = sent.at(-1)!.body.reply_markup.inline_keyboard
  expect(kb.map((r: any) => r[0].text)).toEqual(['1. Resume from summary', '2. Resume full session', "3. Don't ask me again"])
  apiP.push({ callback_query: { id: 'cb-m3', chat_instance: 'x', data: kb[2][0].callback_data, from: { id: JOEY, is_bot: false, first_name: 'J' },
    message: { message_id: 9001, date: Math.floor(Date.now() / 1000), chat: { id: JOEY, type: 'private' }, text: 'menu' } } })
  expect(await until(() => chosen(panes.p).some(x => x.id === 'm3'), 10000)).toBe(true)
  expect(chosen(panes.p).find(x => x.id === 'm3')).toMatchObject({ idx: 2 })
  expect(await until(() => calls('p', a.id, 'applied').length === 1, 8000)).toBe(true)
  expect(calls('p', a.id, 'resolve')[0]!.body).toMatchObject({ option_id: '3', expected_version: 1, resolved_by: 'joey' })
  await sleep(1500)
  expect(calls('p', a.id, 'cancel')).toHaveLength(0)
}, 30000)

test('an Action for one question never drives identical labels after a question or main pane changes', async () => {
  const p = panes.c, reg = join(root,'sessions')
  const [main,pid] = tm('display-message','-p','-t',p.name,'#{pane_id} #{pane_pid}').stdout.trim().split(' ')
  const original = join(reg,pid+'.json'), row = JSON.parse(readFileSync(original,'utf8'))
  const other = {name:p.name,menu:join(root,'split-menu.json'),out:join(root,'split-chosen.jsonl')}
  const [split,spid] = tm('split-window','-h','-t',main,'-P','-F','#{pane_id} #{pane_pid}',process.execPath,join(root,'fake-tui.ts'),other.menu,other.out).stdout.trim().split(' ')
  const keys = (q: Pane) => existsSync(q.out+'.keys') ? readFileSync(q.out+'.keys').length : 0
  try {
    for (const rebind of [false,true]) {
      const prior = new Set(onsen.actions.keys()), labels = ['A','B']
      draw(p,'input-'+rebind,'選哪個輸入檔？',labels)
      const action = () => made('c',a=>!prior.has(a.id) && a.summary.includes('選哪個輸入檔'))[0]
      expect(await until(()=>!!action(),8000)).toBe(true)
      const a = action()!, press = onsen.press(a.id,'2')
      if (rebind) {
        writeFileSync(join(reg,spid+'.json'), JSON.stringify({...row,pid:Number(spid),sessionId:'different-main',tmux:p.name+':'+split}))
        rmSync(original)
      }
      draw(rebind ? other : p,'output-'+rebind,'選哪個輸出檔？',labels)
      const id = rebind ? split : main
      expect(await until(()=>tm('capture-pane','-p','-t',id).stdout.includes('選哪個輸出檔'),3000)).toBe(true)
      const counts = [keys(p),keys(other)]
      expect(await control(conn,press)).toBe(202)
      expect(await until(()=>calls('c',a.id,'cancel').length>0,5000)).toBe(true)
      expect(calls('c',a.id,'applied')).toHaveLength(0)
      expect([keys(p),keys(other)]).toEqual(counts)
      expect(tm('capture-pane','-p','-t',id).stdout).toContain('選哪個輸出檔')
      await sleep(600)
    }
  } finally {
    writeFileSync(original, JSON.stringify(row)); rmSync(join(reg,spid+'.json'),{force:true})
    tm('kill-pane','-t',split)
  }
}, 30000)

test('a pressed Action waits once while two main candidates exist and resumes on its original question', async () => {
  const p = panes.c, reg = join(root,'sessions')
  const main = tm('display-message','-p','-t',p.name,'#{pane_id}').stdout.trim()
  draw(p,'resume-input','選哪個來源資料夾？',['first','second'])
  const action = () => made('c',a=>a.summary.includes('選哪個來源資料夾'))[0]
  expect(await until(()=>!!action(),8000)).toBe(true)
  const a = action()!, press = onsen.press(a.id,'2')
  const [split,pid] = tm('split-window','-h','-t',main,'-P','-F','#{pane_id} #{pane_pid}','cat').stdout.trim().split(' ')
  const rival = join(reg,pid+'.json')
  try {
    writeFileSync(rival,JSON.stringify({pid:Number(pid),sessionId:'extra',cwd:conn.ws,kind:'interactive',status:'idle',tmux:p.name+':'+split}))
    const before = existsSync(p.out+'.keys') ? readFileSync(p.out+'.keys').length : 0
    const notices = () => onsen.connector.filter(n => n.who==='c' && n.body.body?.includes('找不到主對話那一格'))
    const old = notices().length
    expect(await control(conn,press)).toBe(202)
    expect(await until(()=>notices().length===old+1,4000)).toBe(true)
    await sleep(1200)
    expect(existsSync(p.out+'.keys') ? readFileSync(p.out+'.keys').length : 0).toBe(before)
    expect(calls('c',a.id,'applied')).toHaveLength(0)
    rmSync(rival)
    expect(await until(()=>calls('c',a.id,'applied').length===1,8000)).toBe(true)
    expect(chosen(p).find(x=>x.id==='resume-input')).toMatchObject({idx:1,label:'second'})
    expect(notices()).toHaveLength(old+1)
  } finally { rmSync(rival,{force:true}); tm('kill-pane','-t',split) }
}, 20000)

test('a resolved Action waiting on registry identity cannot apply to an identical reopened question', async () => {
  const p = panes.c, [main] = tm('list-panes','-t',p.name,'-F','#{pane_id}').stdout.trim().split('\n')
  const title = '同一題文字？', labels = ['A','B']
  draw(p,'first-episode',title,labels)
  const action = () => made('c', a => a.summary.includes(title))[0]
  expect(await until(()=>!!action(),8000)).toBe(true)
  const a = action()!, inputCount = () => existsSync(p.out+'.keys') ? readFileSync(p.out+'.keys').length : 0
  const before = inputCount()
  const [split,pid] = tm('split-window','-h','-t',main,'-P','-F','#{pane_id} #{pane_pid}','cat').stdout.trim().split(' ')
  const rival = join(root,'sessions',pid+'.json')
  try {
    writeFileSync(rival,JSON.stringify({pid:Number(pid),sessionId:'extra',cwd:conn.ws,kind:'interactive',status:'idle',tmux:p.name+':'+split}))
    const offset = onsen.connector.length
    expect(await control(conn,onsen.press(a.id,'2'))).toBe(202)
    expect(await until(()=>onsen.connector.slice(offset).some(n=>n.body.body?.includes('找不到主對話那一格')),4000)).toBe(true)
    rmSync(p.menu)
    expect(await until(()=>calls('c',a.id,'cancel').length===1,5000)).toBe(true)
    draw(p,'second-episode',title,labels); rmSync(rival)
    expect(await until(()=>made('c', x=>x.id!==a.id && x.summary.includes(title)).length>0,8000)).toBe(true)
    expect(calls('c',a.id,'applied')).toHaveLength(0)
    expect(inputCount()).toBe(before)
    expect(onsen.connector.slice(offset).filter(n=>n.body.body?.includes('請從目前的選單重新選擇'))).toHaveLength(1)
  } finally { rmSync(rival,{force:true}); tm('kill-pane','-t',split) }
}, 25000)
