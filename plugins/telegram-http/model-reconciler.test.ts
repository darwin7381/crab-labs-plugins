import { expect, test } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ModelReconciler, modelPane } from './model-reconciler'
import { pickContinueOption } from './switch-picker'
import { detectStartupPicker } from './startup-picker'
import { wallKey } from './usage-wall'

const fable = 'claude-fable-5-2', opus = 'claude-opus-5-5'
const rule = '─'.repeat(78)
const prompt = (model: string, before = '', draft = '') =>
  [before, rule, '❯ ' + draft, rule, '  ' + model + ' · 5h 64% · 7d 68%', '  ⏵⏵ auto mode on'].join('\n')
const limit = [
  "  ⎿  You've hit your Fable limit · resets Dec 4 at 5pm (Asia/Taipei)",
  '     /usage-credits to finish what you’re working on.', '  What do you want to do?',
  '    1. Stop and wait for limit to reset', '  ❯ 2. Wait here, then continue automatically at Dec 4 at 5pm',
  '    3. Switch to usage credits', '  Enter to confirm · Esc to cancel',
].join('\n')
const confirm = (name: string) => [
  '  This conversation is cached for the current model. Switching to ' + name, '  means the full history gets re-read.',
  '  ❯ 1. Yes, switch to ' + name, '    2. No, go back', '  Enter to confirm · Esc to cancel',
].join('\n')

function rig(tmux = 'test-pane') {
  const root = mkdtempSync(join(tmpdir(), 'model-'))
  const manifest = join(root, '.cc-agent.json'), transcript = join(root, 'main.jsonl')
  const fact = join(root, 'usage-wall', wallKey(tmux) + '.model.json')
  writeFileSync(manifest, JSON.stringify({ tmux_session: tmux, model: fable, other: { keep: 9 } }), { mode: 0o640 })
  writeFileSync(transcript, '')
  const r = { screen: prompt('Fable 5.2'), busy: false, opens: 'Opus 5.5', now: Date.now() + 5000,
    keys: [] as string[], replies: [] as string[], restarts: 0, root, manifest, fact }
  const record = (row: object, at = r.now) => appendFileSync(transcript, JSON.stringify({ timestamp: new Date(at).toISOString(), ...row }) + '\n')
  const useModel = (model: string, at = r.now) => record({ type: 'api-request', querySource: 'repl_main_thread', params: { model } }, at)
  useModel(fable, r.now - 1000)
  let typed = ''
  const notify = async (s: string) => { r.replies.push(s) }
  const d: ConstructorParameters<typeof ModelReconciler>[0] = {
    workspace: root, stateDir: root, wallDir: join(root, 'usage-wall'), tmux, agent: 'test',
    now: () => r.now, transcript: () => transcript, occupied: () => false, log: m => { throw Error(m) },
    pane: async () => modelPane(r.screen, { idle: !r.busy, turn: r.busy ? 'turn-17' : undefined }, '%91'),
    type: async (target, current) => {
      expect(current()).toBe(true)
      const m = JSON.parse(readFileSync(manifest, 'utf8'))
      expect(Number.isFinite(Date.parse(m.model_decided_at))).toBe(true)
      typed = target; r.keys.push('/model ' + target)
      if (r.opens) r.screen = confirm(r.opens)
      return true
    },
    key: async key => {
      r.keys.push(key); r.screen = key === 'Escape' ? prompt('Fable 5.2') : prompt(r.opens)
      if (key === 'Enter') {
        record({ type: 'user', message: { content: '<command-name>/model</command-name><command-args>' + typed + '</command-args>' } })
        record({ type: 'user', message: { content: '<local-command-stdout>Set model to `' + r.opens + '`</local-command-stdout>' } })
      }
    },
    limit: async pane => {
      const pk = detectStartupPicker(pane)!
      r.keys.push(pk.options[pickContinueOption(pk.options)!])
      r.screen = prompt('Fable 5.2', '', 'draft')
    },
    notify,
  }
  let c = new ModelReconciler(d)
  return Object.assign(r, {
    io: d, readFact: () => JSON.parse(readFileSync(fact, 'utf8')),
    request: (target: string | null = opus, at = r.now, id?: string) => c.request(target, at, id),
    ticks: async (n = 1) => { for (let i = 0; i < n; i++) { r.now += 1000; await c.tick() } },
    reopen: () => { c = new ModelReconciler(d) },
    record, useModel, transcript, observed: () => c.observed(),
    registration: () => JSON.parse(readFileSync(manifest, 'utf8')),
  })
}

test('limit → draft prompt → /model → 2.1.332 confirmation → verified status and one result', async () => {
  const r = rig(); r.screen = limit
  await r.request()
  expect(r.registration()).toEqual({ tmux_session: 'test-pane', model: fable, other: { keep: 9 }, model_decided_at: new Date(r.now).toISOString() })
  expect(statSync(r.manifest).mode & 0o777).toBe(0o640)
  await r.ticks(180)
  expect(r.keys).toEqual(['Stop and wait for limit to reset'])
  expect(r.replies).toHaveLength(1); expect(r.replies[0]).toContain('正在等上限選單')
  r.screen = prompt('Fable 5.2'); await r.ticks(8)
  expect(r.keys).toEqual(['Stop and wait for limit to reset', '/model ' + opus, 'Enter'])
  expect(r.replies).toHaveLength(2)
  expect(r.replies[1]).toContain('✅ test 現在是 ' + opus)
  expect(r.replies[1]).toContain('暫時改用 ' + opus + '，登記還是 ' + fable)
  expect(r.replies[1]).toContain('/model ' + fable + ' 或「回到登記」')
  expect(r.readFact()).toEqual({ model: opus, source: 'tg-model', at: expect.any(String) })
})

test('save the intent immediately, preserve the confirmed override while waiting for the turn, then deliver one result', async () => {
  const r = rig(); r.busy = true
  await r.request()
  expect(r.registration()).not.toHaveProperty('model_override')
  expect(r.replies[0]).toContain('正在等回合 turn-17 結束，等完就換')
  r.now += 35 * 60_000
  await r.ticks(4)
  expect(r.keys).toEqual([]); expect(r.restarts).toBe(0)
  r.busy = false
  await r.ticks(6)
  expect(r.keys).toEqual(['/model ' + opus, 'Enter'])
  expect(r.registration().model_override).toBe(opus)
  expect(r.replies.filter(s => s.startsWith('✅'))).toHaveLength(1)
})

test('two unconfirmed submissions stop; a later proof from the same PID cannot claim a restart', async () => {
  const r = rig(); r.opens = ''
  await r.request(); await r.ticks(125)
  expect(r.keys).toEqual(['/model '+opus, '/model '+opus])
  expect(r.replies).toHaveLength(1); expect(r.replies[0]).toContain('兩次送出')
  r.useModel(opus); r.reopen(); await r.ticks(3)
  expect(r.replies).toHaveLength(1)
  expect(r.registration().model_override).toBe(opus)
  expect(r.readFact().source).toBe('tg-model')
})

test('a manual command without Set output waits for a real turn in its main transcript', async () => {
  const r = rig(); await r.ticks()
  r.record({ type: 'user', message: { content: '<command-name>/model</command-name>\n<command-args>' + opus + '</command-args>' } })
  r.screen = prompt('Opus 5.5')
  r.record({ type: 'assistant', isSidechain: true, message: { model: opus } })
  await r.ticks(6)
  expect(r.keys).toEqual([]); expect(r.registration().model).toBe(fable)
  expect(r.registration()).not.toHaveProperty('model_override')
  expect(existsSync(r.fact)).toBe(false)
  r.useModel(opus)
  const confirmed = new Date(r.now).toISOString()
  await r.ticks()
  expect(r.readFact()).toEqual({ model: opus, source: 'tmux-model', at: confirmed })
  await r.ticks(4)
  expect(r.registration()).toMatchObject({ model: fable, model_override: opus }); expect(r.keys).toEqual([])
  expect(r.replies).toHaveLength(0)
})

test('an uncommanded change is reported once across restarts; chat text or draft cannot prove a model', async () => {
  const r = rig(); r.opens = 'Fable 5.2'
  r.screen = prompt('Fable 5.2', '  Opus 5.5 · 7d 42%', 'Opus 5.5'); await r.ticks(4)
  expect(r.replies).toEqual([]); expect(r.keys).toEqual([])
  r.screen = prompt('Opus 5.5', '  Fable 5.2 · 7d 42%'); await r.ticks(5)
  expect(r.keys).toEqual([]); expect(await r.observed()).toBe(fable)
  r.useModel(opus); await r.ticks(8)
  expect(r.registration().model).toBe(fable); expect(r.keys).toEqual([])
  r.reopen(); await r.ticks(180)
  expect(r.replies).toHaveLength(1); expect(r.replies[0]).toContain(`test 主對話目前是 ${opus}，登記 ${fable}，暫時改用 未設定`)
  expect(existsSync(r.fact)).toBe(false)
  expect(modelPane(prompt('', '  Fable 5.2')).model).toBeNull()
})

test('with lanes off a limit menu alone takes the passive option on the next tick', async () => {
  const r = rig(); r.screen = limit; await r.ticks(3)
  expect(r.keys).toEqual(['Stop and wait for limit to reset']); expect(r.replies).toEqual([])
  expect(pickContinueOption(['Wait here', 'Switch to usage credits'])).toBeNull()
})

test('Esc a confirmation naming a different model and report the failure once', async () => {
  const r = rig(); r.opens = 'Opus 5'
  await r.request(); await r.ticks(180); r.reopen(); await r.ticks(4)
  expect(r.keys).toEqual(['/model ' + opus, 'Escape'])
  expect(r.replies).toHaveLength(1); expect(r.replies[0]).toContain('已按 Esc')
})

test('the default selection is resolved by its main transcript even when the footer is unreadable', async () => {
  const r = rig(); r.opens = 'Opus 5.5 (default)'
  await r.request('default'); await r.ticks(3)
  expect(r.keys).toEqual(['/model default', 'Enter'])
  r.screen = prompt('Opus 5.5'); await r.ticks(3)
  expect(r.registration()).toMatchObject({ model: fable, model_override: 'default' })
  expect(r.readFact()).toEqual({ model: opus, source: 'tg-model', at: expect.any(String) })
  r.reopen(); await r.ticks(5)
  expect(r.keys).toEqual(['/model default', 'Enter'])
  expect(r.replies.filter(s => s.startsWith('✅'))).toHaveLength(1)
})

test('the last Telegram decision wins while a previous submission is being transcribed', async () => {
  const r = rig(); r.opens = ''
  await r.request(); await r.ticks(2)
  expect(r.keys).toEqual(['/model ' + opus])
  r.screen = prompt('Opus 5.5')
  r.now += 35 * 60_000  // the first command waited in the UI before the operator returned to the tier
  await r.request(fable); await r.ticks()
  r.reopen()  // the connector restarts before the superseded override reaches the transcript
  r.record({ type: 'user', message: { content: '<command-name>/model</command-name>\n<command-args>' + opus + '</command-args>' } })
  r.record({ type: 'api-request', params: { model: opus } })
  await r.ticks(2)
  expect(r.registration().model).toBe(fable)
  expect(r.registration()).not.toHaveProperty('model_override')
})

test('invalid or mismatched registration never sends keys or replaces a manifest', async () => {
  const r = rig()
  await expect(r.request('x; echo no')).rejects.toThrow()
  writeFileSync(r.manifest, '{"tmux_session":"another-pane","model":"old"}')
  await expect(r.request()).rejects.toThrow()
  expect(r.keys).toEqual([]); expect(r.registration().model).toBe('old')
})

test('a new confirmation after a return to the prompt and another turn belongs to the terminal', async () => {
  const r = rig(); r.opens = ''
  await r.request(); await r.ticks(2)
  r.busy = true; r.now += 20 * 60_000
  await r.ticks(2)
  expect(r.keys).toEqual(['/model ' + opus])
  r.busy = false; r.opens = 'Opus 5.5'; r.screen = confirm(r.opens)
  await r.ticks(4)
  expect(r.keys).toEqual(['/model ' + opus])
  expect(r.restarts).toBe(0); expect(r.replies.filter(s => s.startsWith('✅'))).toHaveLength(0)
})

test('the fact uses the wall key and the UTC confirmation time; idle polls and repeated requests keep it intact', async () => {
  const r = rig('team/east:2')
  const state = join(r.io.wallDir, 'team_east_2.json')
  mkdirSync(r.io.wallDir)
  writeFileSync(state, '{"in_wall":true}')
  await r.ticks(3); r.reopen(); await r.ticks()
  await r.request(fable)
  expect(existsSync(r.fact)).toBe(false)
  r.opens = ''; r.now++
  await r.request(); await r.ticks(2)
  expect(existsSync(r.fact)).toBe(false)
  r.screen = prompt('Opus 5.5'); await r.ticks()
  expect(existsSync(r.fact)).toBe(false)
  r.useModel(opus)
  const confirmed = { model: opus, source: 'tg-model', at: new Date(r.now).toISOString() }
  await r.ticks()
  expect(JSON.parse(readFileSync(join(r.io.wallDir, 'team_east_2.model.json'), 'utf8'))).toEqual(confirmed)
  expect(readFileSync(state, 'utf8')).toBe('{"in_wall":true}')
  const inode = statSync(r.fact).ino
  r.now += 60_000; r.reopen(); await r.ticks(3); await r.request()
  expect(r.readFact()).toEqual(confirmed)
  expect(statSync(r.fact).ino).toBe(inode)
})

test('an uncommanded departure withdraws the old wall fact and preserves the override', async () => {
  const r = rig()
  await r.request(); await r.ticks(5)
  const first = r.readFact()
  r.screen = prompt('Fable 5.2')
  await r.ticks(2)
  expect(r.readFact()).toEqual(first)
  r.useModel(fable); await r.ticks()
  expect(existsSync(r.fact)).toBe(false)
  await r.ticks(5)
  expect(r.registration()).toMatchObject({model: fable, model_override: opus})
  expect(r.replies.at(-1)).toContain(`目前是 ${fable}，登記 ${fable}，暫時改用 ${opus}`)
  expect(existsSync(r.fact)).toBe(false)
  expect(r.keys).toEqual(['/model ' + opus, 'Enter'])
})

test('Telegram and tmux can change CLI selections for the same API model without refreshing the fact', async () => {
  const r = rig()
  await r.request(); await r.ticks(5)
  const fact = r.readFact(), inode = statSync(r.fact).ino
  r.opens = 'Opus 5.5 (default)'
  await r.request('default'); await r.ticks(3)
  r.screen = prompt('Opus 5.5'); await r.ticks(2)
  expect(r.registration()).toMatchObject({ model: fable, model_override: 'default' })
  expect(r.readFact()).toEqual(fact)
  r.reopen()
  r.record({ type: 'user', message: { content: '<command-name>/model</command-name>\n<command-args>' + opus + '</command-args>' } })
  r.record({ type: 'api-request', querySource: 'repl_main_thread', params: { model: opus } })
  await r.ticks(3)
  expect(r.registration()).toMatchObject({ model: fable, model_override: opus })
  expect(r.readFact()).toEqual(fact)
  expect(statSync(r.fact).ino).toBe(inode)
})

test('restarting between fact publication and owner notification keeps the same file and timestamp', async () => {
  const r = rig()
  const deliver = r.io.notify
  r.io.notify = async () => { throw Error('delivery pending') }
  r.io.log = msg => expect(msg).toBe('delivery pending')
  await r.request(); await r.ticks(4)
  const fact = r.readFact(), inode = statSync(r.fact).ino
  r.now += 60_000
  r.io.notify = deliver
  r.reopen(); await r.ticks(3)
  expect(r.readFact()).toEqual(fact)
  expect(statSync(r.fact).ino).toBe(inode)
  expect(r.replies).toHaveLength(1)
})

test('the API model preserves a pinned snapshot and strips the CLI context-window suffix', async () => {
  const r = rig(); r.opens = opus + '-20261101[1m]'
  await r.request(opus + '-20261101[1m]'); await r.ticks(5)
  expect(r.registration()).toMatchObject({ model: fable, model_override: opus + '-20261101' })
  expect(r.readFact().model).toBe(opus + '-20261101')
})

test('an existing alias fact survives an upgrade without acquiring a new confirmation time', async () => {
  const r = rig()
  const legacy = JSON.stringify({ model: opus, at: '2026-01-01T00:00:00Z', source: 'tmux-statusline', selection: 'default' })
  mkdirSync(r.io.wallDir)
  writeFileSync(r.fact, legacy)
  writeFileSync(r.manifest, JSON.stringify({ ...r.registration(), model: 'default' }))
  r.screen = prompt('Opus 5.5'); r.useModel(opus); r.reopen(); await r.ticks(3)
  expect(readFileSync(r.fact, 'utf8')).toBe(legacy)
  expect(r.keys).toEqual([])
  r.opens = 'Fable 5.2'; await r.request(fable); await r.ticks(5)
  expect(r.readFact()).toEqual({ model: fable, source: 'tg-model', at: expect.any(String) })
})

test('a delayed publication retains the confirmation time from before a later wall', async () => {
  const r = rig()
  r.opens = ''
  await r.request(); await r.ticks(2)
  writeFileSync(r.io.wallDir, 'simulate an unavailable fact directory')
  r.io.log = msg => expect(msg).toContain(r.io.wallDir)
  r.screen = prompt('Opus 5.5'); r.useModel(opus)
  const at = new Date(r.now).toISOString(); await r.ticks()
  unlinkSync(r.io.wallDir)
  r.now += 60_000; r.reopen(); await r.ticks(3)
  expect(r.readFact()).toEqual({ model: opus, source: 'tg-model', at })
})

test('an upgrade waits for transcript evidence before republishing an old footer-based result', async () => {
  const r = rig()
  const since = r.now - 5000, at = new Date(since + 1000).toISOString()
  writeFileSync(r.manifest, JSON.stringify({ ...r.registration(), model: opus }))
  writeFileSync(join(r.root, 'model-reconcile.json'), JSON.stringify({ tmux: 'test-pane', id: 'old-job',
    target: opus, previous: fable, source: 'telegram', since, attempts: 1, typed: since, restart: 0, warned: false }))
  mkdirSync(r.io.wallDir)
  writeFileSync(r.fact, JSON.stringify({ model: opus, at, source: 'tmux-statusline', selection: opus }))
  r.screen = prompt('Opus 5.5'); r.reopen(); await r.ticks(3)
  expect(r.replies.filter(m=>m.includes('換版前沒做成'))).toHaveLength(1)
  r.useModel(opus); await r.ticks(); r.reopen(); await r.ticks(4)
  expect(existsSync(r.fact)).toBe(false)
  expect(r.keys).toHaveLength(0)
  expect(r.replies.filter(m=>m.startsWith('✅'))).toHaveLength(0)
})

function localSelection(r: ReturnType<typeof rig>, target = opus, label = 'Opus 5.5') {
  r.record({ type: 'user', message: { content: '<command-name>/model</command-name><command-args>' + target + '</command-args>' } })
  r.record({ type: 'user', message: { content: '<local-command-stdout>Set model to `' + label + '`</local-command-stdout>' } })
}

test('only a complete quota footer below a prompt can accelerate polling', () => {
  const footer = '  Opus 5.5 · 5h 64% · 7d 68%'
  expect(modelPane(prompt('Opus 5.5')).model).toBe(opus)
  for (const screen of [
    'Opus 5.5', '  Opus 5.5', footer, prompt('Opus 5.5').replace(footer, '  Opus 5.5'),
    prompt('Opus 5.5').replace(footer, '  請選擇模型\n  ❯ Opus 5.5'),
    prompt('Opus 5.5').replace(footer, footer + '\n  這是折行的內文'),
    prompt('Opus 5.5').replace(footer, '  Opus 5.5 · 5h\n  64% · 7d 68%'),
    prompt('Opus 5.5').replace(footer, footer + '\n' + footer),
    [footer, rule, '❯', rule, '  ? for shortcuts'].join('\n'),
    [rule, '上回合引用的模型', rule, footer].join('\n'),
  ]) expect(modelPane(screen).model).toBeNull()
})

test('a manual command and its output confirm with no pane or later turn, including a manual return to the active override', async () => {
  const r = rig()
  r.io.pane = async () => null
  localSelection(r, '', 'Opus 5.5')
  let at = new Date(r.now).toISOString()
  await r.ticks(3)
  expect(r.registration()).toMatchObject({ model: fable, model_override: opus })
  expect(r.readFact()).toEqual({ model: opus, source: 'tmux-model', at })
  r.useModel(fable); await r.ticks()
  expect(existsSync(r.fact)).toBe(false)
  localSelection(r)
  at = new Date(r.now).toISOString()
  await r.ticks(3); r.reopen(); await r.ticks()
  expect(r.readFact()).toEqual({ model: opus, source: 'tmux-model', at })
  expect(r.replies.filter(s => s.startsWith('✅'))).toHaveLength(0)
  expect(r.keys).toEqual([])
})

test('newer contrary evidence in the main transcript wins over the picker, stdout, and footer', async () => {
  const r = rig()
  r.opens = ''; await r.request(); await r.ticks(2)
  localSelection(r)
  r.screen = prompt('Opus 5.5')
  r.useModel(fable)
  await r.ticks(2)
  expect(await r.observed()).toBe(fable)
  expect(r.replies).toEqual([])
  expect(existsSync(r.fact)).toBe(false)
  const pane = r.io.pane
  r.io.pane = async () => null
  r.record({ type: 'assistant', message: { model: opus + '-20261101' } })
  await r.ticks(3)
  expect(existsSync(r.fact)).toBe(false)
  r.useModel(opus)
  await r.ticks()
  expect(existsSync(r.fact)).toBe(false)
  r.io.pane = pane; r.opens = 'Opus 5.5'; await r.ticks(20)
  expect(r.readFact()).toMatchObject({ model: opus, source: 'tg-model' })
  expect(r.keys).toEqual(['/model '+opus,'/model '+opus,'Enter'])
  expect(r.replies.filter(s => s.startsWith('✅'))).toHaveLength(1)
})

test('a command already in the transcript when Telegram registers cannot confirm that decision, even at identical timestamps', async () => {
  const r = rig()
  r.opens = ''; r.io.pane = async () => null
  r.record({ type: 'user', message: { content: '<command-name>/model</command-name><command-args>' + opus + '</command-args>' } })
  await r.request()
  r.record({ type: 'user', message: { content: '<local-command-stdout>Set model to `Opus 5.5`</local-command-stdout>' } })
  await r.ticks(3)
  expect(existsSync(r.fact)).toBe(false)
  expect(r.replies.filter(s => s.startsWith('✅'))).toHaveLength(0)
  r.useModel(opus); await r.ticks(2)
  expect(existsSync(r.fact)).toBe(false)
  expect(r.registration()).not.toHaveProperty('model_override')
})

test('another session cannot complete an outstanding submission on the previous main', async () => {
  const r = rig()
  r.opens = ''; await r.request(); await r.ticks(2)
  const other = join(r.root, 'replacement.jsonl')
  writeFileSync(other, JSON.stringify({sessionId:'replacement',type:'assistant',timestamp:new Date(r.now).toISOString(),message:{model:opus}}) + '\n')
  r.io.transcript = () => other
  r.io.pane = async () => null
  await r.ticks(4)
  expect(r.replies).toHaveLength(1); expect(r.replies[0]).toContain('正在等主對話 pane')
  expect(existsSync(r.fact)).toBe(false)
  r.io.pane = async () => modelPane(prompt('Opus 5.5'), {idle:true}, '%92')
  r.reopen(); await r.ticks(180)
  expect(r.keys).toEqual(['/model '+opus])
  expect(r.replies).toHaveLength(2); expect(r.replies[1]).toContain('主對話已改綁'); expect(existsSync(r.fact)).toBe(false)
})

test('a footer-based fact dated after all real evidence cannot release a newer wall, even for the same model', async () => {
  const r = rig()
  mkdirSync(r.io.wallDir)
  writeFileSync(r.fact, JSON.stringify({model:fable, source:'tg-model', at:new Date(r.now).toISOString()}))
  r.reopen(); await r.ticks(3)
  expect(existsSync(r.fact)).toBe(false)
  expect(await r.observed()).toBe(fable)
  expect(r.replies).toHaveLength(0)
})

test('selecting the registered tier removes the old override only after the switch is proven', async () => {
  const r = rig()
  await r.request(); await r.ticks(5)
  const before = r.readFact()
  r.busy = true; r.opens = 'Fable 5.2'
  await r.request(fable)
  expect(r.registration().model_override).toBe(opus)
  expect(r.readFact()).toEqual(before)
  r.busy = false; await r.ticks(6)
  expect(r.readFact()).toEqual({model:fable, source:'tg-model', at:expect.any(String)})
  expect(r.replies.at(-1)).toContain('已回到登記 ' + fable)
  expect(r.replies.filter(s => s.startsWith('✅'))).toHaveLength(2)
  r.reopen(); await r.ticks(3)
  expect(r.keys).toEqual(['/model '+opus, 'Enter', '/model '+fable, 'Enter'])
})

test('a manual return clears only the override, after the main transcript confirms', async () => {
  const r = rig()
  await r.request(); await r.ticks(5)
  r.record({type:'user', message:{content:'<command-name>/model</command-name><command-args>'+fable+'</command-args>'}})
  await r.ticks(3)
  expect(r.registration().model_override).toBe(opus)
  r.useModel(fable)
  await r.ticks(4)
  expect(r.registration()).toEqual({tmux_session:'test-pane', model:fable, other:{keep:9}, model_decided_at:expect.any(String)})
  expect(r.readFact().source).toBe('tmux-model')
  expect(r.replies).toHaveLength(1)
  expect(r.keys).toEqual(['/model '+opus, 'Enter'])
})

test('returning uses the human-edited tier, including edits made while the override was pending', async () => {
  const r = rig(), sonnet = 'claude-sonnet-5-5'
  r.busy = true; await r.request()
  writeFileSync(r.manifest, JSON.stringify({...r.registration(), model:sonnet, ownerNote:42}))
  r.busy = false; await r.ticks(6)
  expect(r.registration()).toMatchObject({model:sonnet, model_override:opus, ownerNote:42})
  expect(r.replies.at(-1)).toContain('登記還是 '+sonnet)
  r.opens = 'Sonnet 5.5'; await r.request(null); await r.ticks(5)
  expect(r.registration()).toEqual({tmux_session:'test-pane', model:sonnet, other:{keep:9}, ownerNote:42, model_decided_at:expect.any(String)})
  expect(r.readFact().model).toBe(sonnet)
  expect(r.keys).toEqual(['/model '+opus, 'Enter', '/model '+sonnet, 'Enter'])
})

test('a manifest without an assigned tier can use an override and return to the CLI default', async () => {
  const r = rig()
  writeFileSync(r.manifest, JSON.stringify({tmux_session:'test-pane', other:19}))
  await r.ticks(4); expect(r.keys).toEqual([])
  await r.request(); await r.ticks(5)
  expect(r.registration()).toEqual({tmux_session:'test-pane', other:19, model_override:opus, model_decided_at:expect.any(String)})
  r.opens = 'Fable 5.2 (default)'
  await r.request(null); await r.ticks(6)
  expect(r.registration()).toEqual({tmux_session:'test-pane', other:19, model_decided_at:expect.any(String)})
  expect(r.readFact().model).toBe(fable)
})

test('an explicit reset removes a redundant override without refreshing the wall fact', async () => {
  const r = rig()
  writeFileSync(r.manifest, JSON.stringify({...r.registration(), model_override:fable}))
  r.opens = 'Fable 5.2'
  await r.request(fable); await r.ticks(5)
  expect(r.registration()).not.toHaveProperty('model_override')
  expect(r.keys).toEqual(['/model '+fable,'Enter']); expect(existsSync(r.fact)).toBe(false)
})

test('an invalid human-entered tier is reported before clearing a working override', async () => {
  const r = rig()
  const original = JSON.stringify({...r.registration(), model:'invalid tier', model_override:opus})
  writeFileSync(r.manifest, original)
  await expect(r.request(null)).rejects.toThrow('登記 model')
  expect(readFileSync(r.manifest, 'utf8')).toBe(original)
  expect(r.keys).toEqual([])
})

test('a later genuine manual choice of the old override is still accepted', async () => {
  const r = rig()
  await r.request(); await r.ticks(5)
  r.opens = 'Fable 5.2'; await r.request(null); await r.ticks(4); r.reopen()
  localSelection(r)
  await r.ticks(3)
  expect(r.registration()).toMatchObject({model:fable, model_override:opus})
  expect(r.readFact().source).toBe('tmux-model')
  expect(r.replies.filter(s => s.startsWith('✅'))).toHaveLength(2)
})

test('an old checkpoint cannot recreate an override after the owner restored the tier', async () => {
  const r = rig()
  writeFileSync(join(r.root, 'model-reconcile.json'), JSON.stringify({tmux:'test-pane', job:{id:'old-switch',
    target:opus, previous:fable, source:'telegram', since:r.now-1000, typed:r.now-500, attempts:1, restart:0}}))
  r.reopen()
  await r.ticks(5)
  expect(r.registration()).toEqual({tmux_session:'test-pane', model:fable, other:{keep:9}})
  expect(r.keys).toEqual([])
  expect(r.replies).toHaveLength(1); expect(r.replies[0]).toContain('換版前沒做成')
})

test('a cold-start difference and a saved legacy correction only notify the owner', async () => {
  for (const saved of [false, true]) {
    const r = rig()
    r.useModel(opus)
    if (saved) writeFileSync(join(r.root, 'model-reconcile.json'), JSON.stringify({tmux:'test-pane',
      job:{id:'old', source:'drift', target:fable, previous:opus, since:r.now-1000, attempts:0, typed:0}}))
    r.reopen(); await r.ticks(6); r.reopen(); await r.ticks(180)
    expect(r.keys).toEqual([]); expect(r.restarts).toBe(0)
    expect(r.replies).toHaveLength(1); expect(existsSync(r.fact)).toBe(false)
    expect(r.registration()).not.toHaveProperty('model_override')
  }
})

test('a decision tombstone survives a reset, a daemon restart, and a command transcribed 31 seconds late', async () => {
  const r = rig(); r.opens = ''
  await r.request(); await r.ticks(2)
  const oldAt = r.now
  r.opens = 'Fable 5.2'; await r.request(null); await r.ticks(5)
  const reset = r.registration()
  r.reopen(); r.now += 31_000
  localSelection(r); await r.ticks(5)
  await r.request(opus, oldAt)
  expect(r.registration()).toEqual(reset)
  expect(reset).not.toHaveProperty('model_override')
  expect(r.replies.filter(m => m.includes('tmux 手動切換'))).toHaveLength(0)
  expect(r.replies.filter(m => m.includes('延遲的舊送鍵或後來的手動選擇'))).toHaveLength(1)
  expect(r.keys).toEqual(['/model '+opus,'/model '+fable,'Enter'])
})

test('a confirmed alias for the registered version clears the override through either control', async () => {
  for (const source of ['telegram', 'tmux']) {
    const r = rig()
    writeFileSync(r.manifest, JSON.stringify({...r.registration(), model:opus, model_override:fable}))
    if (source === 'telegram') await r.request('opus')
    else localSelection(r, 'opus')
    await r.ticks(5)
    expect(r.registration()).not.toHaveProperty('model_override')
    expect(r.readFact().model).toBe(opus)
  }
})

test('unowned confirmations, drafts, active turns and recent client input wait from the first poll', async () => {
  for (const blocker of ['picker', 'draft', 'turn', 'client']) {
    const r = rig()
    const normal = r.io.pane
    r.io.pane = async () => modelPane(blocker === 'picker' ? confirm('Opus 5.5') :
      prompt('Fable 5.2', '', blocker === 'draft' ? 'new-typing' : ''), {
      idle:true, turn:blocker === 'turn' ? 'live' : undefined, attended:blocker === 'client',
    }, '%91')
    await r.request()
    expect(r.replies).toHaveLength(1); expect(r.replies[0]).toContain('正在等')
    r.reopen(); await r.ticks(180)
    expect(r.keys).toEqual([]); expect(r.replies).toHaveLength(1)
    r.io.pane = normal; await r.ticks(5)
    expect(r.replies).toHaveLength(2); expect(r.replies[1]).toContain('✅')
  }
})

test('missing manual output reports the wait; stderr releases the pending Telegram selection', async () => {
  const r = rig()
  await r.request(); r.now++
  r.record({type:'user',message:{content:'<command-name>/model</command-name><command-args>sonnet</command-args>'}})
  await r.ticks()
  expect(r.replies).toHaveLength(1); expect(r.keys).toEqual([])
  await r.ticks(180); expect(r.replies).toHaveLength(1)
  r.record({type:'user',message:{content:'<local-command-stderr>unknown model</local-command-stderr>'}})
  await r.ticks(5)
  expect(r.keys).toEqual(['/model '+opus,'Enter']); expect(r.replies).toHaveLength(2)
})

test('a failed bridge receipt survives restart and a later request, retried by original message id', async () => {
  const r = rig(), ids: string[] = []
  const receipt = {held:true, why:'failed', onsenId:'123', conversationId:'9'}
  r.io.log = () => {}
  r.io.notify = async (_text, key, prior) => {
    ids.push(key)
    if (prior) expect(prior).toEqual(receipt)
    return receipt
  }
  await r.request(); await r.ticks(6)
  const before = r.readFact()
  expect(ids).toHaveLength(1)
  r.reopen(); r.io.notify = async (_text, key, prior) => { ids.push(key); expect(prior).toEqual(receipt) }
  await r.ticks(20)
  expect(ids).toEqual([ids[0], ids[0]])
  expect(r.readFact()).toEqual(before); expect(r.keys).toHaveLength(2)
})

test('only our submitted command owns its model question, row, cursor and exact requested snapshot', async () => {
  const cases = [
    {screen: '  Switch model?\n  ❯ 1. Yes\n    2. No, go back\n  Enter to confirm · Esc to cancel', key: 'Escape'},
    {screen: confirm(opus+'-20261102'), key: 'Escape'},
    {screen: confirm('Opus 5.5'), key: 'Escape'},
    {screen: confirm(opus+'-20261101').replace('❯ 1.', '  1.').replace('  2.', '❯ 2.'), key: 'Escape'},
    {screen: '  Switch model?\n  Change destination?\n  ❯ 1. Yes, switch to '+opus+'-20261101\n    2. No, go back\n  Enter to confirm · Esc to cancel', key:null},
    ...[opus+'-20261101','Fable 5.2'].map(name => ({screen: '  Switch destination?\n  ❯ 1. Yes, switch to '+name+'\n    2. No, go back\n  Enter to confirm · Esc to cancel', key:null})),
  ]
  for (const {screen, key} of cases) {
    const r = rig(); r.opens = ''
    const target = opus+'-20261101'
    await r.request(target); await r.ticks()
    r.screen = screen; await r.ticks(180)
    expect(r.keys).toEqual(key ? ['/model '+target, key] : ['/model '+target])
    expect(r.replies.filter(m => m.includes('未確認'))).toHaveLength(1)
    expect(r.replies.at(-1)).toContain(key ? '已按 Esc' : '需要你處理')
    expect(existsSync(r.fact)).toBe(false)
  }
})

test('history at startup cannot become a new manual decision, regardless of manifest mtime', async () => {
  const manual = rig()
  localSelection(manual)
  utimesSync(manual.manifest, new Date(manual.now+60000), new Date(manual.now+60000))
  manual.reopen(); await manual.ticks(6)
  expect(manual.registration()).not.toHaveProperty('model_override')
  expect(manual.keys).toEqual([]); expect(manual.replies).toHaveLength(1)
  expect(manual.replies[0]).toContain('主對話目前是 '+opus)
  expect(existsSync(manual.fact)).toBe(false)

  const match = rig()
  writeFileSync(match.manifest, JSON.stringify({...match.registration(), model_override:opus}))
  match.useModel(opus); match.reopen(); await match.ticks(6)
  expect(match.keys).toEqual([]); expect(match.replies).toEqual([]); expect(existsSync(match.fact)).toBe(false)
})

test('an alias resolving to a different version of the registered family remains an override', async () => {
  const r = rig()
  writeFileSync(r.manifest, JSON.stringify({...r.registration(), model:'claude-opus-4-6'}))
  await r.request('opus'); await r.ticks(6)
  expect(r.registration().model_override).toBe('opus')
  expect(r.readFact().model).toBe(opus)
})

test('the first wait is acknowledged even when a draft only appears at the final submission check', async () => {
  const r = rig(), ready = r.io.type
  r.io.type = async () => '輸入框的草稿清空'
  await r.request(); await r.ticks()
  expect(r.keys).toEqual([]); expect(r.replies).toHaveLength(1)
  expect(r.replies[0]).toContain('正在等輸入框的草稿清空')
  r.io.type = ready; await r.ticks(5)
  expect(r.replies).toHaveLength(2); expect(r.replies[1]).toContain('✅')
})

test('a prefilled override wins over a matching historical local command across cold starts', async () => {
  const r = rig()
  localSelection(r, fable, 'Fable 5.2')
  writeFileSync(r.manifest, JSON.stringify({...r.registration(), model_override:opus}))
  r.reopen(); await r.ticks(5); r.reopen(); await r.ticks(180)
  expect(r.registration().model_override).toBe(opus)
  expect(r.keys).toEqual([])
  expect(r.replies).toHaveLength(1)
  expect(r.replies[0]).toContain('主對話目前是 '+fable)
  expect(existsSync(r.fact)).toBe(false)
})

test('two choices in one Telegram second use the original Onsen IDs, including replay after restart', async () => {
  const r = rig(); r.busy = true
  const at = Math.floor(r.now / 1000) * 1000
  expect(await r.request(opus, at, '9007199254740992')).toBe(true)
  expect(await r.request(null, at, '9007199254740993')).toBe(true)
  r.reopen()
  expect(await r.request(opus, at, '9007199254740992')).toBe(false)
  expect(await r.request(null, at, '9007199254740993')).toBe(false)
  expect(r.registration()).not.toHaveProperty('model_override')
  expect(r.registration().model_decision_id).toBe('9007199254740993')
  expect(r.replies).toHaveLength(3); expect(r.replies.filter(m=>m.includes('已由較新的選擇取代'))).toHaveLength(1)
  expect(r.keys).toEqual([])
})

test('a lone manual selection stays silent through 360 seconds and resumes its observed command after restart', async () => {
  const r = rig()
  r.record({type:'user',message:{content:'<command-name>/model</command-name><command-args>'+opus+'</command-args>'}})
  await r.ticks(); r.reopen(); await r.ticks(360)
  expect(r.replies).toHaveLength(0); expect(r.registration()).not.toHaveProperty('model_override')
  r.useModel(opus); await r.ticks(2)
  expect(r.registration().model_override).toBe(opus)
  expect(r.readFact().source).toBe('tmux-model'); expect(r.replies).toHaveLength(0)
})

test('the second submission deadline persists a failure during pane loss and replays its notice just once', async () => {
  const r = rig(); r.busy = true; r.opens = ''
  await r.request(); r.busy = false
  while (r.keys.length < 2) await r.ticks()
  r.io.pane = async () => null
  r.io.log = () => {}
  const attempts: string[] = []
  r.io.notify = async (_text, key) => { attempts.push(key); throw Error('local bridge offline') }
  await r.ticks(16)
  const state = JSON.parse(readFileSync(join(r.root,'model-reconcile.json'),'utf8'))
  expect(state.job.halted).toBe(true)
  expect(state.notices.map((n: any) => n.key)).toEqual(attempts)
  r.reopen()
  r.io.notify = async (msg, key) => { attempts.push(key); r.replies.push(msg) }
  await r.ticks(360); r.reopen(); await r.ticks(20)
  expect(attempts).toEqual([state.job.id+':failure',state.job.id+':failure'])
  expect(r.replies).toHaveLength(2); expect(r.replies[1]).toContain('/restart')
  expect(r.keys).toHaveLength(2)
})

test('TG and terminal selections retain only the base model on restart', async () => {
  for (const source of ['telegram','tmux']) {
    const r = rig()
    writeFileSync(r.manifest, JSON.stringify({...r.registration(), model:opus, model_override:fable}))
    r.opens = 'Opus 5.5 (1m context)'
    if (source === 'telegram') await r.request(opus+'[1m]')
    else localSelection(r, opus+'[1m]',r.opens)
    await r.ticks(5); r.reopen(); await r.ticks(5)
    expect(r.registration()).not.toHaveProperty('model_override')
    expect(r.readFact().model).toBe(opus)
    expect(r.keys).toEqual(source === 'telegram' ? ['/model '+opus+'[1m]','Enter'] : [])
  }
})

test('stderr, terminal input, a failed send, a different binding or a restart revokes both confirmation keys', async () => {
  for (const cause of ['stderr','user','failed','rebound','restart','prompt','other keys']) {
    for (const label of ['Opus 5.5','Sonnet 4.6']) {
      const r = rig(); let binding = 'main-1', attended = false, mark: string | undefined
      const type = r.io.type
      r.io.type = async (...args) => {
        await type(...args)
        if (cause === 'failed') throw Error('send failed')
        mark = 'my command'
        return {press:mark}
      }
      r.io.pane = async () => modelPane(r.screen,{idle:true,binding,attended,modelPress:mark},'%91')
      await r.request(); await r.ticks()
      if (cause === 'stderr') {
        r.record({type:'user',message:{content:'<command-name>/model</command-name><command-args>'+opus+'</command-args>'}})
        r.record({type:'user',message:{content:'<local-command-stderr>error</local-command-stderr>'}})
      } else if (cause === 'user') attended = true
      else if (cause === 'rebound') binding = 'main-2'
      else if (cause === 'restart') r.reopen()
      else if (cause === 'prompt') {
        // Observe the actual question first, then a complete different prompt on the final pre-key look.
        const read = r.io.pane; let reads = 0
        r.io.pane = async () => { if (++reads === 2) r.screen = prompt('Fable 5.2'); return read() }
      }
      else if (cause === 'other keys') mark = undefined
      r.screen = cause === 'prompt' ? r.screen : confirm(label)
      await r.ticks()
      r.screen = confirm(label); binding = 'main-1'; attended = false
      await r.ticks(125)
      expect(r.keys).toEqual(['/model '+opus])
      expect(r.replies.filter(m=>m.includes('未確認'))).toHaveLength(1)
      expect(r.replies.filter(m=>m.includes('正在等')).length).toBeLessThanOrEqual(1)
    }
  }
})

test('an unrelated draft after a confirmed return cannot claim an unrecorded old send, including after reboot', async () => {
  const r = rig(); r.opens = ''
  await r.request(); await r.ticks(2)
  r.opens = 'Fable 5.2'; await r.request(null); await r.ticks(5)
  r.now += 3600_000; r.reopen(); await r.ticks()
  const activityAt = r.now
  r.io.pane = async () => modelPane(r.screen,{idle:true,attended:true,activityAt},'%91')
  localSelection(r)
  expect(await r.observed()).toBe(opus)
  await r.ticks(3)
  expect(r.registration()).not.toHaveProperty('model_override')
  expect(existsSync(r.fact)).toBe(false)
  expect(r.replies.at(-1)).toContain('延遲的舊送鍵或後來的手動選擇')
  expect(r.keys).toEqual(['/model '+opus,'/model '+fable,'Enter'])
})

test('later terminal activity cannot relabel a paired successful connector command as manual', async () => {
  const r = rig()
  await r.request(); await r.ticks(4)
  const original = r.registration(), proof = r.readFact()
  const onPane = Date.parse(proof.at)
  r.io.pane = async () => modelPane(r.screen,{idle:true,attended:true,activityAt:onPane},'%91')
  await r.ticks(5)
  expect(r.registration()).toEqual(original)
  expect(r.readFact()).toEqual(proof)
  expect(r.replies).toHaveLength(1)
})

test('first deployment retires a previous writer job once and keeps the live model; this writer resumes', async () => {
  for (const legacy of [undefined,'1.58.0']) {
    const r = rig(), at = new Date(r.now-30000).toISOString()
    writeFileSync(r.manifest,JSON.stringify({...r.registration(),model_override:opus,model_decided_at:at,model_decision_id:'41'}))
    writeFileSync(join(r.root,'model-reconcile.json'),JSON.stringify({tmux:'test-pane',job:{
      writerVersion:legacy,id:'old-request',decisionId:'41',source:'telegram',target:opus,previous:fable,since:Date.parse(at),attempts:0,typed:0}}))
    r.reopen(); await r.ticks(3); r.reopen(); await r.ticks(180)
    expect(r.keys).toEqual([]); expect(r.replies).toHaveLength(1); expect(r.replies[0]).toContain('換版前沒做成')
    expect(r.replies[0]).toContain('/model '+opus); expect(r.replies[0]).toContain('41')
    expect(await r.observed()).toBe(fable); expect(existsSync(r.fact)).toBe(false)
  }
  const r = rig(); r.busy = true; await r.request(opus,r.now,'42')
  r.reopen(); r.busy = false; await r.ticks(6)
  expect(r.keys).toEqual(['/model '+opus,'Enter']); expect(r.registration().model_override).toBe(opus)
  expect(r.replies.map(x=>x.startsWith('✅'))).toEqual([false,true])
})

test('one old prompt frame after submission preserves the owned question; a positive different menu does not', async () => {
  for (const different of [true,false]) {
    const r = rig(); r.busy = true; r.opens = ''
    await r.request(); r.busy = false; await r.ticks(2)
    expect(r.keys).toEqual(['/model '+opus])
    if (different) r.screen = confirm('high').replace(/This conversation.*\n.*re-read\./,'Change effort level?')
    await r.ticks()
    r.opens = 'Opus 5.5'; r.screen = confirm(r.opens)
    await r.ticks(180); r.reopen(); await r.ticks(3)
    expect(r.keys).toEqual(different ? ['/model '+opus] : ['/model '+opus,'Enter'])
    expect(r.replies).toHaveLength(2)
    expect(r.replies[0]).toContain('正在等回合')
    expect(r.replies[1]).toContain(different ? '需要你處理' : '✅')
    if (different) { expect(r.replies[1]).toContain('畫面'); expect(r.registration()).not.toHaveProperty('model_override') }
  }
})

test('a first submission keeps its authority through a blank redraw longer than the retry interval', async () => {
  const r = rig(); r.busy = true; r.opens = ''
  await r.request(); r.busy = false; await r.ticks(2)
  r.screen = ''; await r.ticks(20)
  expect(r.keys).toEqual(['/model '+opus])
  expect(r.replies).toHaveLength(1)
  r.opens = 'Opus 5.5'; r.screen = confirm(r.opens); await r.ticks(3)
  expect(r.keys).toEqual(['/model '+opus,'Enter'])
  expect(r.replies.map(m => m.startsWith('✅'))).toEqual([false,true])
  expect(r.registration().model_override).toBe(opus)
})

test('a base-model turn before submission or after it cannot verify a requested 1m window', async () => {
  const r = rig(); r.busy = true; r.opens = ''
  await r.request(fable+'[1m]'); r.useModel(fable); await r.ticks(10)
  expect(r.keys).toEqual([]); expect(r.replies.filter(x=>x.startsWith('✅'))).toHaveLength(0)
  r.busy = false; await r.ticks(2); r.useModel(fable); await r.ticks(2)
  expect(r.keys).toEqual(['/model '+fable+'[1m]']); expect(r.replies.filter(x=>x.startsWith('✅'))).toHaveLength(0)
  r.useModel(fable+'[1m]'); await r.ticks()
  expect(r.replies.filter(x=>x.includes('✅') && x.includes('[1m]'))).toHaveLength(1)
  expect(r.registration()).not.toHaveProperty('model_override')
})

test('manual stderr in the same poll or a later poll, including after restart, sends no Telegram message', async () => {
  for (const split of [false,true]) {
    const r = rig(); await r.ticks()
    r.record({type:'user',message:{content:'<command-name>/model</command-name><command-args>'+opus+'</command-args>'}})
    if (split) { await r.ticks(3); r.reopen() }
    r.record({type:'user',message:{content:'<local-command-stderr>unknown model</local-command-stderr>'}})
    await r.ticks(360); r.reopen(); await r.ticks(3)
    expect(r.keys).toEqual([]); expect(r.replies).toEqual([])
    expect(r.registration()).not.toHaveProperty('model_override'); expect(existsSync(r.fact)).toBe(false)
  }
})

test('a crash on either file rename recovers the numbered intent without assuming success', async () => {
  for (const cut of ['model-reconcile.json','.cc-agent.json']) {
    const r = rig(), id = '3401'
    // Exit the separate process immediately after the real atomic rename, before the caller returns.
    const script = `
      import { mock } from 'bun:test'
      const file = ${JSON.stringify(new URL('./atomic-json.ts',import.meta.url).href)}
      const { writeJsonAtomic: write } = await import(file)
      mock.module(file, () => ({ writeJsonAtomic(path, ...args) {
        const result = write(path, ...args)
        if (path.endsWith('/'+${JSON.stringify(cut)})) process.exit(73)
        return result
      } }))
      const { ModelReconciler } = await import(${JSON.stringify(new URL('./model-reconciler.ts',import.meta.url).href)})
      const r = new ModelReconciler({workspace:${JSON.stringify(r.root)},stateDir:${JSON.stringify(r.root)},wallDir:${JSON.stringify(r.io.wallDir)},
        tmux:'test-pane',agent:'test',transcript:()=>${JSON.stringify(r.transcript)},now:()=>${r.now}})
      await r.request(${JSON.stringify(opus)},${r.now},'3401')`
    const child = Bun.spawnSync([process.execPath,'--no-env-file','-e',script])
    expect({code:child.exitCode, error:child.stderr.toString()}).toEqual({code:73, error:''})
    expect(JSON.parse(readFileSync(join(r.root,'model-reconcile.json'),'utf8')).job).toMatchObject({decisionId:id,target:opus,writerVersion:expect.any(String)})
    expect(r.registration().model_decision_id).toBe(cut === '.cc-agent.json' ? id : undefined)
    expect(r.registration()).not.toHaveProperty('model_override')
    r.reopen(); await r.ticks(6); r.reopen(); await r.ticks(6)
    expect(r.keys).toEqual(['/model '+opus,'Enter']); expect(r.registration().model_override).toBe(opus)
    expect(r.replies).toHaveLength(1); expect(r.replies[0]).toContain('✅')
  }
})

test('a manifest decision without its job or completion receipt is reported exactly once', async () => {
  for (const partial of [false,true]) {
    const r = rig(); r.busy=true; await r.request(opus,r.now,'3402')
    const path = join(r.root,'model-reconcile.json'), state = JSON.parse(readFileSync(path,'utf8'))
    if (partial) { delete state.job.decisionId; writeFileSync(path, JSON.stringify(state)) }
    else unlinkSync(path)
    r.replies.length=0; r.busy=false; r.reopen(); await r.ticks(120); r.reopen(); await r.ticks(120)
    expect(r.keys).toEqual([]); expect(r.replies).toHaveLength(1); expect(r.replies[0]).toContain('3402')
    expect(r.replies[0]).toContain('請重新送'); expect(r.registration()).not.toHaveProperty('model_override')
  }
})

test('a failed TG command cannot adopt a later same-model run, including in the same transcript read', async () => {
  const r = rig(); r.opens=''; await r.request(); await r.ticks()
  r.record({type:'user',message:{content:'<command-name>/model</command-name><command-args>'+opus+'</command-args>'}})
  r.record({type:'user',message:{content:'<local-command-stderr>unknown model</local-command-stderr>'}})
  r.useModel(opus); await r.ticks(20); r.reopen(); await r.ticks(3)
  expect(r.keys).toEqual(['/model '+opus]); expect(r.replies).toHaveLength(1); expect(r.replies[0]).toContain('未確認')
  expect(r.registration()).not.toHaveProperty('model_override'); expect(existsSync(r.fact)).toBe(false)
})

test('a transcript line already partly written at submission cannot verify the switch', async () => {
  const r=rig(); r.opens=''; r.busy=true; await r.request()
  const row=JSON.stringify({type:'assistant',timestamp:new Date(r.now+2000).toISOString(),message:{model:opus}})
  appendFileSync(r.transcript,row.slice(0,-1))
  r.busy=false; await r.ticks(2)
  appendFileSync(r.transcript,row.slice(-1)+'\n')
  await r.ticks(2)
  expect(r.keys).toEqual(['/model '+opus]); expect(r.registration()).not.toHaveProperty('model_override')
  expect(r.replies.filter(x=>x.startsWith('✅'))).toHaveLength(0)
  r.useModel(opus); await r.ticks(); expect(r.registration().model_override).toBe(opus)
})
